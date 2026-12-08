'use strict';

const { db, now, GIFT_DIR } = require('./db');
const crypto = require('node:crypto');
const { sendHtml, redirect, readBody, parseForm, sendFile } = require('./http');
const { layout, esc, SITE_NAME, CAMPAIGN } = require('./templates');
const telegram = require('./telegram');
const whatsapp = require('./whatsapp');
const visitors = require('./visitors');
const hours = require('./hours');
const auth = require('./auth');
const mailer = require('./mailer');

/* ------------------------------------------------------------------ *
 * Destination queries (locale with English fallback)
 * ------------------------------------------------------------------ */

function listDestinations(locale, { onlyEligible = true } = {}) {
  const rows = db
    .prepare(
      `SELECT d.id, d.country_code, d.flag, d.eligible,
              COALESCE(t.name, ten.name)            AS name,
              COALESCE(NULLIF(t.blurb, ''), '')     AS blurb,
              COALESCE(NULLIF(t.cities, ''), ten.cities) AS cities,
              ten.name                              AS name_en
         FROM destinations d
    LEFT JOIN destination_translations t   ON t.destination_id = d.id AND t.locale = ?
    LEFT JOIN destination_translations ten ON ten.destination_id = d.id AND ten.locale = 'en'
        ${onlyEligible ? 'WHERE d.eligible = 1' : ''}
     ORDER BY d.sort_order, d.id`
    )
    .all(locale);
  return rows;
}

function getDestination(code, locale) {
  return db
    .prepare(
      `SELECT d.id, d.country_code, d.flag, d.eligible,
              COALESCE(t.name, ten.name)            AS name,
              COALESCE(NULLIF(t.blurb, ''), '')     AS blurb,
              COALESCE(NULLIF(t.cities, ''), ten.cities) AS cities,
              ten.name                              AS name_en
         FROM destinations d
    LEFT JOIN destination_translations t   ON t.destination_id = d.id AND t.locale = ?
    LEFT JOIN destination_translations ten ON ten.destination_id = d.id AND ten.locale = 'en'
        WHERE UPPER(d.country_code) = UPPER(?)`
    )
    .get(locale, code);
}

function countryBlurb(row, locale, t) {
  return row.blurb && row.blurb.trim()
    ? row.blurb
    : t(locale, 'dest.blurb', { country: row.name });
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

function register(router) {
  router.get('/', (ctx) => {
    const { locale, t } = ctx;
    const destinations = listDestinations(locale);

    const cards = destinations
      .map((d) => {
        const code = String(d.country_code || '').toLowerCase();
        const photos = {
          th: '/assets/th.jpg',
          my: '/assets/my.jpg',
          mm: '/assets/mm.jpg',
          id: '/assets/id.jpg',
          vn: '/assets/vn.jpg'
        };
        const photo = photos[code] || photos.th;
        return `
        <a class="card card-photo" href="/destinations/${esc(code)}" style="position:relative;overflow:hidden;min-height:260px;display:flex;align-items:flex-end;padding:0;background:#6a4a35;">
          <img src="${photo}" alt="${esc(d.name)}" loading="eager" fetchpriority="high" decoding="async" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;">
          <div style="position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.05),rgba(0,0,0,.58));"></div>
          <div class="card-photo-inner" style="position:relative;z-index:2;padding:18px;">
            <div class="flag" aria-hidden="true">${esc(d.flag)}</div>
            <h3>${esc(d.name)}</h3>
            <p>${esc(countryBlurb(d, locale, t))}</p>
          </div>
        </a>`;
      })
      .join('');

    const coming = [
      { flag: 'ðŸŒ', name: 'Africa', note: 'Coming soon' },
      { flag: 'ðŸŒ', name: 'Asia', note: 'More places coming soon' },
      { flag: 'ðŸŒ', name: 'Europe', note: 'Coming soon' }
    ]
      .map(
        (r) => `
        <div class="card card-soft">
          <div class="flag" aria-hidden="true">${esc(r.flag)}</div>
          <h3>${esc(r.name)}</h3>
          <p>${esc(r.note)}</p>
        </div>`
      )
      .join('');

    const steps = [1, 2, 3]
      .map(
        (n) => `
        <div class="card">
          <span class="step-num">${n}</span>
          <h3>${esc(t(locale, `home.how${n}_t`))}</h3>
          <p>${esc(t(locale, `home.how${n}_d`))}</p>
        </div>`
      )
      .join('');

    const inspire = t(locale, 'inspire');
    const hs = (k, fallback) => { try { const r=db.prepare('SELECT value FROM settings WHERE key=?').get(k); return (r && r.value) || fallback; } catch { return fallback; } };
    const marketsSub = hs('home_markets_sub', t(locale, 'home.markets_sub'));

    const body = `
<section class="hero hero-photo">
  <div class="hero-overlay">
    <div class="wrap hero-inner">
      <p class="eyebrow">${esc(CAMPAIGN)}</p>
      <h1>${esc(t(locale, 'home.hero_title'))}</h1>
      <p class="hero-lead">${esc(t(locale, 'home.hero_sub'))}</p>
      <div class="hero-actions">
        <a class="btn" href="#giveaways">Recent gift giveaways</a>
        <a class="btn btn-ghost hero-ghost" href="#track-card">${esc(t(locale, 'home.track_title'))}</a>
      </div>
      <div class="hero-badges fade-up">
        <span class="hero-badge floaty">Free gifts for families</span>
        <span class="hero-badge">Careful delivery by air</span>
        <span class="hero-badge">Delivery by sea</span>
        <span class="hero-badge">Track your gift online</span>
      </div>
      <div class="hero-trust">
        <span>${esc(t(locale, 'dest.open_anywhere'))}</span>
        <span>${esc(t(locale, 'footer.nofee'))}</span>
      </div>
    </div>
  </div>
</section>

<section class="section" id="account-access">
  <div class="wrap">
    <div class="panel track-panel">
      <div>
        <p class="eyebrow eyebrow-dark">Account</p>
        <h2>Sign up / Log in</h2>
        <p class="muted">Sign up to receive your gift update. Log in to your dashboard to monitor approval, verification code, and gift delivery progress.</p>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-start;">
        <a class="btn" href="/signup">Sign up</a>
        <a class="btn btn-outline" href="/signup/login">Log in</a>
        <a class="btn btn-ghost" href="/signup/status">Check signup status</a>
      </div>
    </div>
  </div>
</section>

<section class="section" id="track-card">
  <div class="wrap">
    <div class="panel track-panel">
      <div>
        <p class="eyebrow eyebrow-dark">${esc(t(locale, 'home.track_title'))}</p>
        <h2>${esc(t(locale, 'home.track_title'))}</h2>
        <p class="muted">${esc(t(locale, 'home.track_sub'))}</p>
      </div>
      <form method="post" action="/claim" class="track-form">
        <label for="track-code">${esc(t(locale, 'claim.code_label'))}</label>
        <div class="track-row">
          <input id="track-code" name="code" type="text" placeholder="${esc(t(locale, 'home.track_placeholder'))}" autocomplete="off" spellcheck="false" required>
          <button class="btn" type="submit">${esc(t(locale, 'home.track_btn'))}</button>
        </div>
        <p class="muted track-note">${esc(t(locale, 'dest.open_anywhere'))}</p>
      </form>
    </div>
  </div>
</section>

<section class="section about-band" id="about-us">
  <div class="wrap">
    <p class="eyebrow eyebrow-dark">About Little Lantern Gifting Cargo</p>
    <h2>Brighten every moment with Little Lantern Gifting Cargo</h2>
    <p class="lead">Brighten every moment with Little Lantern Gifting Cargo, your trusted gifting and cargo partner. Sign up this December and receive a complimentary gift for you and your family at no cost?our way of welcoming you to a smarter, more thoughtful way to give. Whether you?re celebrating a client, rewarding your team, or surprising someone special, Little Lantern Gifting Cargo makes gifting easy, memorable, and beautifully delivered.</p>

    <div class="grid" style="margin-top:18px;">
      <div class="card fade-up"><div class="service-icon">🎁</div><h3>A Free Gift for You and Your Family</h3><p>Join the Little Lantern Gifting Cargo community this December and receive a free gift for you and your family at no cost. It?s a simple way to experience the quality, care, and attention we put into every package.</p></div>
      <div class="card fade-up"><div class="service-icon">?</div><h3>Thoughtful Gifts for Every Occasion</h3><p>From client appreciation and employee recognition to birthdays, farewells, and milestone celebrations, our curated gift options are chosen to leave a lasting impression.</p></div>
      <div class="card fade-up"><div class="service-icon">🚢</div><h3>Gifting Backed by Reliable Cargo &amp; Delivery</h3><p>As a dedicated gifting and cargo company, we handle packaging and delivery with care?ensuring your gifts arrive safely, on time, and in perfect condition, near or far.</p></div>
    </div>
    <div class="grid" style="margin-top:18px;">
      <div class="card fade-up"><div class="service-icon">💎</div><h3>Luxury Meets Practicality</h3><p>Our selections blend elegance with everyday usefulness. From premium keepsakes and branded items to practical essentials, we offer gifts people will truly value and remember.</p></div>
      <div class="card fade-up"><div class="service-icon">?</div><h3>Simple, Stress-Free Experience</h3><p>Signing up is quick and easy. Once you?re in, Little Lantern Gifting Cargo makes it simple to choose, send, and track your gifts?giving you a smooth experience from selection to delivery.</p></div>
      <div class="card fade-up"><div class="service-icon">🤝</div><h3>Why Choose Little Lantern Gifting Cargo?</h3><p>Little Lantern Gifting Cargo combines the warmth of thoughtful gifting with the reliability of a cargo service you can trust. Every gift is handled with care, and every delivery is made with purpose.</p></div>
    </div>
    <div class="notice panel" style="margin-top:18px;text-align:center;">
      <strong>Sign up with Little Lantern Gifting Cargo this December and receive your free gift for you and your family at no cost?because every great connection deserves a bright beginning.</strong>
    </div>
  </div>
</section>

<section class="section" id="giveaways">
  <div class="wrap">
    <p class="eyebrow eyebrow-dark">Recent gift giveaways</p>
    <h2>Recent gift giveaways</h2>
    <div class="grid" style="margin-top:18px;">
      <article class="card fade-up">
        <img class="card-photo" src="${esc(hs('give1_img','/assets/hero-family.jpg'))}" alt="${esc(hs('give1_title','Smart speaker giveaway'))}" loading="eager" style="height:220px;object-fit:cover;width:100%;display:block;">
        <h3>${esc(hs('give1_title','Smart speaker giveaway'))}</h3>
        <p>A practical home gift prepared for families, packed and delivered with care.</p>
      </article>
      <article class="card fade-up">
        <img class="card-photo" src="${esc(hs('give2_img','/assets/th.jpg'))}" alt="${esc(hs('give2_title','Checklist event giveaway'))}" loading="eager" style="height:220px;object-fit:cover;width:100%;display:block;">
        <h3>${esc(hs('give2_title','Checklist event giveaway'))}</h3>
        <p>Community gift event with simple check-in, confirmation, and happy delivery.</p>
      </article>
      <article class="card fade-up">
        <img class="card-photo" src="${esc(hs('give3_img','/assets/my.jpg'))}" alt="${esc(hs('give3_title','Little Lantern Gifting Cargo gift package'))}" loading="eager" style="height:220px;object-fit:cover;width:100%;display:block;">
        <h3>${esc(hs('give3_title','Little Lantern Gifting Cargo gift package'))}</h3>
        <p>Carefully selected gift packages for families, with tracking and support.</p>
      </article>
      <article class="card fade-up">
        <img class="card-photo" src="/assets/mm.jpg" alt="Family gift delivery" loading="lazy" style="height:220px;object-fit:cover;width:100%;display:block;">
        <h3>Family gift delivery</h3>
        <p>Gifts delivered with care for families.</p>
      </article>
      <article class="card fade-up">
        <img class="card-photo" src="/assets/id.jpg" alt="Community care package" loading="lazy" style="height:220px;object-fit:cover;width:100%;display:block;">
        <h3>Community care package</h3>
        <p>Thoughtful packages prepared for special moments.</p>
      </article>
      <article class="card fade-up">
        <img class="card-photo" src="/assets/vn.jpg" alt="Happy delivery moment" loading="lazy" style="height:220px;object-fit:cover;width:100%;display:block;">
        <h3>Happy delivery moment</h3>
        <p>From our team to your family with care.</p>
      </article>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <p class="eyebrow eyebrow-dark">Recent comments</p>
    <h2>What families say</h2>
    <div class="grid">
      <div class="card"><p>"The update was clear and the gift arrived safely. Thank you."</p><p class="muted"><strong>Siti, Malaysia</strong></p></div>
      <div class="card"><p>"We could check the progress and the support team replied kindly."</p><p class="muted"><strong>Arun, Thailand</strong></p></div>
      <div class="card"><p>"Very happy with the delivery. Everything was handled with care."</p><p class="muted"><strong>Mai, Vietnam</strong></p></div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <p class="eyebrow eyebrow-dark">${esc(t(locale, 'home.how_title'))}</p>
    <h2>${esc(t(locale, 'home.how_title'))}</h2>
    <div class="grid">${steps}</div>
  </div>
</section>

<section class="section section-soft">
  <div class="wrap">
    <p class="eyebrow eyebrow-dark">${esc(t(locale, 'home.markets_title'))}</p>
    <h2>${esc(t(locale, 'home.markets_title'))}</h2>
    <p class="lead">${esc(marketsSub)}</p>
    <div class="grid grid-destinations">${cards}</div>

    <div class="coming-soon">
      <div class="coming-soon-head">
        <h3>${esc(t(locale, 'home.coming_title'))}</h3>
        <p class="muted">${esc(t(locale, 'home.coming_sub'))}</p>
      </div>
      <div class="grid grid-compact">${coming}</div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <p class="eyebrow eyebrow-dark">${esc(t(locale, 'inspire.title'))}</p>
    <h2>${esc(t(locale, 'inspire.title'))}</h2>
    <p class="lead">${esc(t(locale, 'inspire.sub'))}</p>
    <div class="grid inspire-grid">
      <article class="card inspire-card">
        <div class="flag" aria-hidden="true">ðŸ‡¹ðŸ‡­</div>
        <h3>${esc(t(locale, 'inspire.th_title'))}</h3>
        <p>${esc(t(locale, 'inspire.th_text'))}</p>
        <p class="source-link"><a href="${esc(t(locale, 'inspire.th_url'))}" target="_blank" rel="noopener">${esc(t(locale, 'inspire.th_source'))}</a></p>
      </article>
      <article class="card inspire-card">
        <div class="flag" aria-hidden="true">ðŸ‡²ðŸ‡¾</div>
        <h3>${esc(t(locale, 'inspire.my_title'))}</h3>
        <p>${esc(t(locale, 'inspire.my_text'))}</p>
      </article>
      <article class="card inspire-card">
        <div class="flag" aria-hidden="true">ðŸ‡²ðŸ‡²</div>
        <h3>${esc(t(locale, 'inspire.mm_title'))}</h3>
        <p>${esc(t(locale, 'inspire.mm_text'))}</p>
        <p class="source-link"><a href="${esc(t(locale, 'inspire.mm_url'))}" target="_blank" rel="noopener">${esc(t(locale, 'inspire.mm_source'))}</a></p>
      </article>
      <article class="card inspire-card">
        <div class="flag" aria-hidden="true">ðŸ‡®ðŸ‡©</div>
        <h3>${esc(t(locale, 'inspire.id_title'))}</h3>
        <p>${esc(t(locale, 'inspire.id_text'))}</p>
      </article>
    </div>
    <div class="notice notice-warm"><strong>${esc(t(locale, 'inspire.note'))}</strong></div>
  </div>
</section>`;

    sendHtml(ctx.res, 200, layout({ locale, t, body, langLinks: ctx.langLinks, active: 'home' }));
  });

  router.get('/destinations', (ctx) => {
    const { locale, t } = ctx;
    const destinations = listDestinations(locale);

    const cards = destinations
      .map((d) => {
        const code = String(d.country_code || '').toLowerCase();
        const photos = {
          th: '/assets/th.jpg',
          my: '/assets/my.jpg',
          mm: '/assets/mm.jpg',
          id: '/assets/id.jpg',
          vn: '/assets/vn.jpg'
        };
        const photo = photos[code] || photos.th;
        return `
        <a class="card card-photo" href="/destinations/${esc(code)}" style="position:relative;overflow:hidden;min-height:260px;display:flex;align-items:flex-end;padding:0;background:#6a4a35;">
          <img src="${photo}" alt="${esc(d.name)}" loading="eager" fetchpriority="high" decoding="async" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;">
          <div style="position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.05),rgba(0,0,0,.58));"></div>
          <div class="card-photo-inner" style="position:relative;z-index:2;padding:18px;">
            <div class="flag" aria-hidden="true">${esc(d.flag)}</div>
            <h3>${esc(d.name)}</h3>
            <p>${esc(t(locale, 'dest.cities'))}: ${esc(d.cities)}</p>
          </div>
        </a>`;
      })
      .join('');

    const body = `
<section class="section">
  <div class="wrap">
    <p class="eyebrow eyebrow-dark">${esc(SITE_NAME)}</p>
    <h1>${esc(t(locale, 'dest.title'))}</h1>
    <p class="lead">${esc(t(locale, 'dest.sub'))}</p>
    <div class="notice"><strong>${esc(t(locale, 'dest.open_anywhere'))}</strong></div>
    <div class="grid grid-destinations">${cards}</div>
    <div class="panel coming-banner">
      <h3>${esc(t(locale, 'home.coming_title'))}</h3>
      <p class="muted">${esc(t(locale, 'dest.coming_soon'))}</p>
    </div>
  </div>
</section>`;

    sendHtml(ctx.res, 200, layout({ locale, t, body, langLinks: ctx.langLinks, active: 'destinations' }));
  });

  router.get('/destinations/:code', (ctx) => {
    const { locale, t } = ctx;
    const dest = getDestination(ctx.params.code, locale);

    if (!dest) {
      const body = `
<section class="section"><div class="wrap"><div class="panel">
  <h1>${esc(t(locale, 'claim.invalid_title'))}</h1>
  <p>${esc(t(locale, 'claim.invalid_sub'))}</p>
  <a class="btn" href="/destinations">${esc(t(locale, 'common.back'))}</a>
</div></div></section>`;
      return sendHtml(ctx.res, 404, layout({ locale, t, body, langLinks: ctx.langLinks }));
    }

    const body = `
<section class="section">
  <div class="wrap">
    <p class="muted"><a href="/destinations">${esc(t(locale, 'dest.title'))}</a></p>
    <h1><span aria-hidden="true">${esc(dest.flag)}</span> ${esc(dest.name)}</h1>
    <div class="panel">
      <p>${esc(countryBlurb(dest, locale, t))}</p>
      <p><strong>${esc(t(locale, 'dest.cities'))}:</strong> ${esc(dest.cities)}</p>
      ${dest.eligible ? '' : `<p class="muted">${esc(t(locale, 'dest.not_eligible'))}</p>`}
    </div>
    <div class="notice"><strong>${esc(t(locale, 'footer.nofee'))}</strong></div>
  </div>
</section>`;

    sendHtml(ctx.res, 200, layout({ locale, t, body, langLinks: ctx.langLinks, active: 'destinations' }));
  });

  router.get('/support', (ctx) => {
    const { locale, t } = ctx;
    const sent = ctx.query.sent === '1';

    const channels = [];

    const setting = (k,env)=>{ try { const r=db.prepare('SELECT value FROM settings WHERE key=?').get(k); return (r&&r.value)||process.env[env]||''; } catch { return process.env[env]||''; } };
    const waNumber = setting('support_whatsapp','SUPPORT_WHATSAPP');
    if (waNumber) {
      channels.push({
        key: 'whatsapp',
        label: t(locale, 'support.whatsapp') + ' (for Asians abroad / Europe customers)',
        value: whatsapp.pretty(waNumber),
        href: whatsapp.chatLink(
          waNumber,
          `${SITE_NAME}: hello, I have a question about my family's card.`
        ),
        cls: 'btn-wa'
      });
    }

    const lineId = setting('support_line','SUPPORT_LINE');
    if (lineId) {
      const href = /^https?:\/\//i.test(lineId)
        ? lineId
        : `https://line.me/ti/p/${encodeURIComponent(lineId)}`;
      channels.push({
        key: 'line',
        label: t(locale, 'support.line') + ' (for Asians in Asia)',
        value: lineId,
        href,
        cls: 'btn-line'
      });
    }

    const tg = setting('support_telegram','SUPPORT_TELEGRAM');
    if (tg) {
      const handle = String(tg).replace(/^@/, '');
      channels.push({
        key: 'telegram',
        label: t(locale, 'support.telegram'),
        value: `@${handle}`,
        href: /^https?:\/\//i.test(handle) ? handle : `https://t.me/${handle}`,
        cls: 'btn-tg'
      });
    }

    const supportEmail = setting('support_email','SUPPORT_EMAIL');
    if (supportEmail) {
      channels.push({
        key: 'email',
        label: t(locale, 'support.email'),
        value: supportEmail,
        href: `mailto:${supportEmail}`,
        cls: 'btn-ghost'
      });
    }

    const channelButtons = channels.length
      ? `<div class="channels">${channels
          .map(
            (c) => `<a class="btn ${c.cls}" href="${esc(c.href)}"${
              c.key === 'email' ? '' : ' target="_blank" rel="noopener"'
            }>${esc(c.label)}<span class="ch-value">${esc(c.value)}</span></a>`
          )
          .join('')}</div>`
      : `<p class="muted">â€”</p>`;

    /* Care-hours banner: computed on the server, no client JS needed. */
    const visitorTz = String(ctx.req.headers['cf-timezone'] || '') || null;
    const care = hours.status(new Date(), visitorTz);

    const careText = (() => {
      if (care.state === 'online') {
        const until = care.closesAt
          ? ` Â· ${t(locale, 'hours.closes').replace('{when}', care.closesAt)}`
          : '';
        return `${esc(t(locale, 'hours.online'))}${esc(until)}`;
      }
      if (care.state === 'away') {
        const when = (care.next && (care.next.visitorLabel || care.next.officeLabel)) || '';
        return esc(t(locale, 'hours.next_open').replace('{when}', when));
      }
      return esc(t(locale, 'hours.offline'));
    })();

    const careNote =
      care.state === 'online'
        ? t(locale, 'hours.reply_online')
        : care.state === 'away'
          ? t(locale, 'hours.reply_away')
          : t(locale, 'hours.reply_offline');

    const careBanner = `
    <div class="care care-${esc(care.state)}">
      <div class="care-state"><span class="dot"></span>${careText}</div>
      <div class="care-note">${esc(care.note || careNote)}</div>
    </div>`;

    const body = `
<section class="section">
  <div class="wrap">
    <h1>${esc(t(locale, 'support.title'))}</h1>
    <p class="lead">${esc(t(locale, 'support.sub'))}</p>
    ${careBanner}

    ${sent ? `<div class="notice"><strong>${esc(t(locale, 'support.sent'))}</strong></div>` : ''}

    <div class="panel">
      <h2>${esc(t(locale, 'support.channels'))}</h2>
      <p class="muted"><strong>WhatsApp:</strong> for Asians abroad / Europe customers. <strong>LINE:</strong> for Asians in Asia.</p>
      <div class="contact-cards">
        <div class="contact-card">
          <p><strong>WhatsApp</strong></p>
          <p class="muted">For Asians abroad / Europe customers.</p>
          ${waNumber ? `<p><a class="btn btn-sm btn-whatsapp" href="${esc(whatsapp.chatLink(waNumber,'Hello Little Lantern Gifting Cargo, I need help with my gift/signup.'))}" target="_blank" rel="noopener">Open WhatsApp</a></p><div class="qr-desktop-only"><p class="muted small">Scan on PC:</p><img loading="lazy" src="https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(whatsapp.chatLink(waNumber,'Hello Little Lantern Gifting Cargo'))}" alt="WhatsApp QR" width="160" height="160" style="border-radius:12px;border:1px solid #eadcc5;background:#fff;"></div>` : '<p class="muted">WhatsApp link will be added soon.</p>'}
        </div>
        <div class="contact-card">
          <p><strong>LINE</strong></p>
          <p class="muted">For Asians in Asia.</p>
          ${lineId ? `<p><a class="btn btn-sm btn-line" href="${esc(/^https?:\/\//i.test(lineId) ? lineId : 'https://line.me/ti/p/' + encodeURIComponent(lineId))}" target="_blank" rel="noopener">Open LINE</a></p><div class="qr-desktop-only"><p class="muted small">Scan on PC:</p><img loading="lazy" src="https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(/^https?:\/\//i.test(lineId) ? lineId : 'https://line.me/ti/p/' + lineId)}" alt="LINE QR" width="160" height="160" style="border-radius:12px;border:1px solid #eadcc5;background:#fff;"></div>` : '<p class="muted">LINE link will be added soon.</p>'}
        </div>
      </div>
      <div class="notice"><strong>${esc(t(locale, 'support.nofee_note'))}</strong></div>
    </div>

    <div class="panel">
      <h2>${esc(t(locale, 'support.form_title'))}</h2>
      <p class="muted">${esc(t(locale, 'support.form_intro'))}</p>
      <form method="post" action="/support">
        <label for="name">${esc(t(locale, 'claim.name'))}</label>
        <input id="name" name="name" type="text" maxlength="120" autocomplete="name">

        <label for="phone">${esc(t(locale, 'support.phone'))}</label>
        <input id="phone" name="phone" type="tel" maxlength="40" autocomplete="tel">

        <label for="email">${esc(t(locale, 'support.email'))}</label>
        <input id="email" name="email" type="email" maxlength="200" autocomplete="email">

        <label for="subject">${esc(t(locale, 'support.subject'))}</label>
        <input id="subject" name="subject" type="text" maxlength="160">

        <label for="message">${esc(t(locale, 'support.message'))}</label>
        <textarea id="message" name="message" required maxlength="4000"></textarea>

        <input type="text" name="website" tabindex="-1" autocomplete="off" class="hp" aria-hidden="true">

        <div class="form-actions">
          <button class="btn" type="submit">${esc(t(locale, 'support.send'))}</button>
        </div>
      </form>
    </div>
  </div>
</section>`;

    sendHtml(ctx.res, 200, layout({ locale, t, body, langLinks: ctx.langLinks, active: 'support' }));
  });

    router.get('/signup', (ctx) => {
    const { locale, t } = ctx;
    const open = (function(){ try { return (require('./db').getDb().prepare("SELECT value FROM settings WHERE key='signups_open'").get() || {}).value !== '0'; } catch { return true; } })();
    const sent = ctx.query.sent === '1';
    const ref = String(ctx.query.ref || '').trim();
    const body = `
<section class="section">
  <div class="wrap">
    <h1>Sign up for a gift and membership</h1>
    <p class="lead">Register your family. Your Little Lantern Gifting Cargo membership card is included in the delivery package. No fees, ever.</p>
    ${ctx.query.err==='1' ? '<div class="notice notice-error">Please enter your name, phone, a valid email address and a password of at least 6 characters.</div>' : ''}
    ${!open ? '<div class="notice"><strong>Signups are paused right now.</strong> Please check back soon.</div>' : ''}
    ${sent ? '<div class="notice"><strong>Your membership registration was received.</strong><p>Membership code: <span class="mono" style="font-size:1.2rem;">'+esc(ref)+'</span></p><p>We sent an email verification link to your email address. Verify your email and wait for the Little Lantern Gifting Cargo team to approve your registration before dashboard access is activated.</p>'+(ctx.query.mail==='setup' ? '<p class="muted">Email delivery is not configured yet. Please contact support or try again after the email service is enabled.</p>' : '')+'<p><a class="btn" href="/signup/login">Go to log in</a> <a class="btn btn-outline" href="/signup/status?ref='+encodeURIComponent(ref)+'">Check status</a></p></div>' : ''}
    <div class="panel">
      <form method="post" action="/signup">
        <label for="name">Full name</label>
        <input id="name" name="name" type="text" maxlength="120" required>
        <label for="phone">Phone / WhatsApp</label>
        <input id="phone" name="phone" type="text" maxlength="60" required>
        <label for="email">Email (required for account verification)</label>
        <input id="email" name="email" type="email" maxlength="200" required autocomplete="email">
        <p class="small muted">We will send a verification link to this address. We never ask for your email password.</p>
        <label for="city">City</label>
        <input id="city" name="city" type="text" maxlength="120">
        <label for="country">Country</label>
        <select id="country" name="country">
          <option value="TH">Thailand</option>
          <option value="MY">Malaysia</option>
          <option value="MM">Myanmar</option>
          <option value="ID">Indonesia</option>
          <option value="VN">Vietnam</option>
          <option value="OTHER">Other</option>
        </select>
        <label for="password">Create password</label>
        <input id="password" name="password" type="password" minlength="6" maxlength="100" required autocomplete="new-password">
        <label for="ref_code">Referral / claim code (if any)</label>
        <input id="ref_code" name="ref_code" type="text" maxlength="40" value="${esc(String(ctx.query.ref || ctx.query.code || ''))}" placeholder="LL-XXXXXX (optional)">
        <input type="text" name="website" tabindex="-1" autocomplete="off" class="hp" aria-hidden="true">
        <div class="form-actions"><button class="btn" type="submit"${!open ? ' disabled' : ''}>Send signup</button></div>
      </form>
    </div>
  </div>
</section>`;
    sendHtml(ctx.res, 200, layout({ locale, t, body, langLinks: ctx.langLinks, active: 'home' }));
  });

  router.get('/signup/verify', (ctx) => {
    const token = String(ctx.query.token || '');
    if (!/^[A-Za-z0-9_-]{40,80}$/.test(token)) return redirect(ctx.res, '/signup/login?err=verify');
    const tokenHash = auth.sha256(token);
    const row = db.prepare('SELECT id, email_verify_expires_at FROM signups WHERE email_verify_token_hash=?').get(tokenHash);
    if (!row || !row.email_verify_expires_at || Date.parse(row.email_verify_expires_at) < Date.now()) {
      return redirect(ctx.res, '/signup/login?err=verify');
    }
    db.prepare('UPDATE signups SET email_verified_at=?, email_verify_token_hash=NULL, email_verify_expires_at=NULL, updated_at=? WHERE id=?')
      .run(now(), now(), row.id);
    redirect(ctx.res, '/signup/login?verified=1');
  });

  router.get('/signup/status', (ctx) => {
    const ref = String(ctx.query.ref || '').trim().toUpperCase();
    const row = ref ? db.prepare('SELECT ref,status,email_verified_at,membership_card_status,created_at FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref) : null;
    const cardStatus = row && row.membership_card_status || 'signup';
    const body = `
<section class="section"><div class="wrap">
  <h1>Check signup status</h1>
  <p class="lead">Enter your membership signup code to see approval and card-delivery progress.</p>
  <div class="panel">
    <form method="get" action="/signup/status">
      <label for="ref">Signup code</label>
      <input id="ref" name="ref" type="text" value="${esc(ref)}" placeholder="SU-XXXXXX" required>
      <div class="form-actions"><button class="btn" type="submit">Check</button></div>
    </form>
  </div>
  ${ref ? (row ? `<div class="panel"><p><strong>Code:</strong> <span class="mono">${esc(row.ref)}</span></p><p><strong>Registration review:</strong> ${esc(row.status)}</p><p><strong>Email:</strong> ${row.email_verified_at ? 'Verified' : 'Not yet verified'}</p><p><strong>Membership card delivery:</strong> ${esc(cardStatus.replace('_',' '))}</p><p class="muted">For privacy, verification codes and private account details are never displayed on this public page.</p></div>` : '<div class="notice">Code not found. Please check and try again.</div>') : ''}
</div></section>`;
    sendHtml(ctx.res, 200, layout({ locale: ctx.locale, t: ctx.t, body, langLinks: ctx.langLinks, active: 'signup' }));
  });

  router.get('/signup/login', (ctx) => {
    const body = `
<section class="section"><div class="wrap">
  <h1>Log in to your dashboard</h1>
  ${ctx.query.verified==='1' ? '<div class="notice"><strong>Email verified.</strong> Your account will activate after the Little Lantern Gifting Cargo team approves your registration.</div>' : ''}
  ${ctx.query.resent==='1' ? '<div class="notice">A verification email has been sent if the signup code and email match an unverified account.</div>' : ''}
  ${ctx.query.resent==='wait' ? '<div class="notice">Please wait a minute before requesting another verification email.</div>' : ''}
  ${ctx.query.err==='email' ? '<div class="notice notice-error">Please verify the email link we sent before logging in.</div>' : ''}
  ${ctx.query.err==='approval' || ctx.query.pending==='1' ? '<div class="notice">Your registration is still awaiting admin approval. You can check your status using your signup code.</div>' : ''}
  ${ctx.query.err==='verify' ? '<div class="notice notice-error">That verification link is invalid or expired. Contact support to request a new one.</div>' : ''}
  ${ctx.query.err==='1' ? '<div class="notice notice-error">Signup code or password is incorrect.</div>' : ''}
  <p class="lead">Use your signup code and password.</p>
  <div class="panel">
    <form method="post" action="/signup/login">
      <label for="ref">Signup code</label>
      <input id="ref" name="ref" type="text" placeholder="SU-XXXXXX" required>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autocomplete="current-password">
      <div class="form-actions"><button class="btn" type="submit">Log in</button></div>
    </form>
  </div>
  <p class="muted">Use the signup code you received and the password you created.</p>
  <p class="muted">If you were logged out unexpectedly, the free server may have restarted. Just log in again and refresh the page.</p>
  <p class="muted">If you have any problem retrieving your details, kindly contact our customer support.</p>
  <p><a class="btn btn-sm" href="/support">Contact customer support</a></p>
  <div class="panel">
    <h2>Resend email verification</h2>
    <form method="post" action="/signup/resend-verification">
      <label for="resend_ref">Signup code</label><input id="resend_ref" name="ref" type="text" placeholder="SU-XXXXXX" required>
      <label for="resend_email">Email address</label><input id="resend_email" name="email" type="email" required>
      <button class="btn btn-sm" type="submit">Send verification link</button>
    </form>
  </div>
</div></section>`;
    sendHtml(ctx.res, 200, layout({ locale: ctx.locale, t: ctx.t, body, langLinks: ctx.langLinks, active: 'signup' }));
  });

  router.post('/signup/resend-verification', async (ctx) => {
    const form = parseForm(await readBody(ctx.req, 16 * 1024));
    const ref = String(form.ref || '').trim().toUpperCase();
    const email = String(form.email || '').trim().toLowerCase();
    const row = db.prepare('SELECT id, ref, name, email, email_verified_at, email_verify_sent_at FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
    if (row && row.email && row.email.toLowerCase() === email && !row.email_verified_at) {
      const sentAt = row.email_verify_sent_at ? Date.parse(row.email_verify_sent_at) : 0;
      if (Date.now() - sentAt < 60 * 1000) return redirect(ctx.res, '/signup/login?resent=wait');
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = auth.sha256(token);
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      db.prepare('UPDATE signups SET email_verify_token_hash=?, email_verify_expires_at=?, email_verify_sent_at=?, updated_at=? WHERE id=?')
        .run(tokenHash, expiresAt, now(), now(), row.id);
      const baseUrl = (process.env.BASE_URL || (ctx.req.headers.host ? 'https://' + ctx.req.headers.host : '')).replace(/\/+$/, '');
      const verifyUrl = baseUrl + '/signup/verify?token=' + encodeURIComponent(token);
      const result = await mailer.sendTransactional({
        to: email,
        subject: 'Verify your Little Lantern Gifting Cargo membership email',
        text: ['Hello ' + (row.name || 'member') + ',', '', 'Verify your email address using this link (valid for 24 hours):', verifyUrl].join('\n'),
        html: '<p>Hello ' + esc(row.name || 'member') + ',</p><p>Verify your email address using the link below. It is valid for 24 hours.</p><p><a href="' + esc(verifyUrl) + '">Verify my email</a></p>'
      });
      if (!result.ok) console.warn('[signup] verification resend failed:', result.error || 'email provider unavailable');
    }
    redirect(ctx.res, '/signup/login?resent=1');
  });

  router.post('/signup/login', async (ctx) => {
    const form = parseForm(await readBody(ctx.req, 32 * 1024));
    const ref = String(form.ref||'').trim().toUpperCase();
    const password = String(form.password||'');
    const row = db.prepare('SELECT ref, phone, status, approved_at, email_verified_at, password_salt, password_hash FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
    if (!row) return redirect(ctx.res, '/signup/login?err=1');
    const ok = row.password_hash && row.password_salt
      ? auth.verifyPassword(password, row.password_salt, row.password_hash)
      : false;
    if (!ok) return redirect(ctx.res, '/signup/login?err=1');
    if (!row.email_verified_at) return redirect(ctx.res, '/signup/login?err=email');
    if (!(row.approved_at || row.status === 'approved')) return redirect(ctx.res, '/signup/login?err=approval');
    const token = Buffer.from(row.ref + ':' + (row.password_hash||'').slice(0,16)).toString('base64url');
    ctx.res.appendHeader('Set-Cookie', 'll_user=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
    redirect(ctx.res, '/account');
  });

  router.get('/account', (ctx) => {
    const raw = (ctx.cookies && ctx.cookies.ll_user) || '';
    let ref=''; let key='';
    try { const s2 = Buffer.from(raw, 'base64url').toString('utf8'); const parts=s2.split(':'); ref=parts[0]||''; key=parts[1]||''; } catch {}
    const row = ref ? db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref) : null;
    const ok = row && ((row.password_hash && key === String(row.password_hash).slice(0,16)) || (!row.password_hash && key === String(row.phone||'')));
    if (!ok) return redirect(ctx.res, '/signup/login');
    if (!row.email_verified_at) return redirect(ctx.res, '/signup/login?err=email');
    if (!(row.approved_at || row.status === 'approved')) return redirect(ctx.res, '/signup/login?err=approval');
    const statusLabel = {pending:'Pending review',waiting:'Waiting / in review',approved:'Approved',denied:'Not approved',delivered:'Delivered'}[row.status] || row.status;
    const statusClass = row.status==='approved' ? 'badge badge-ok' : (row.status==='waiting' ? 'badge badge-warn' : 'badge');
    const refCount = (db.prepare("SELECT COUNT(*) AS c FROM signups WHERE UPPER(ref_code)=UPPER(?)").get(row.ref) || {c:0}).c || 0;
    const level = refCount >= 10 ? 'Professional' : (refCount >= 3 ? 'Task collector' : 'Beginner');
    const nextLevel = refCount >= 10 ? 'Top level reached' : (refCount >= 3 ? (10-refCount) + ' more to reach Professional' : (3-refCount) + ' more to reach Task collector');
    const shareLink = (process.env.BASE_URL || (ctx.req.headers.host ? 'https://' + ctx.req.headers.host : '')).replace(/\/+$/,'') + '/signup?ref=' + encodeURIComponent(row.ref);
    const cardStages = [
      { key: 'signup', label: 'Signup', detail: 'Membership requested' },
      { key: 'pending', label: 'Pending', detail: 'Card preparation pending' },
      { key: 'in_route', label: 'In Route', detail: 'Card travelling with your delivery package' },
      { key: 'delivered', label: 'Delivered', detail: 'Membership card delivered' }
    ];
    const cardStatus = cardStages.some(x => x.key === row.membership_card_status) ? row.membership_card_status : 'signup';
    const cardIndex = cardStages.findIndex(x => x.key === cardStatus);
    const membershipCard = `
  <div class="panel" id="membership-card">
    <h2>Your Little Lantern Gifting Cargo membership card</h2>
    <p class="muted">Your physical membership card is included in your delivery package.</p>
    <div style="max-width:440px;padding:22px;border-radius:18px;background:linear-gradient(135deg,#6d150f,#9e3020 58%,#d9a441);color:#fff8ee;box-shadow:0 14px 34px rgba(45,20,10,.22);position:relative;overflow:hidden;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
        <div style="font-size:11px;letter-spacing:1.4px;font-weight:800;line-height:1.2;min-width:0;">LITTLE LANTERN GIFTING CARGO</div><div style="font-size:26px;">🏮</div>
      </div>
      <div style="margin-top:26px;font-size:11px;letter-spacing:2px;opacity:.9;">MEMBERSHIP CARD</div>
      <div style="font-size:20px;font-weight:800;margin-top:5px;overflow-wrap:anywhere;">${esc(row.name || 'Member')}</div>
      <div style="display:flex;justify-content:space-between;gap:12px;margin-top:22px;font-size:12px;">
        <span>MEMBER ID<br><strong style="font-size:14px;">${esc(row.ref)}</strong></span>
        <span style="text-align:right;">CARD TYPE<br><strong>COMMUNITY MEMBER</strong></span>
      </div>
      <div style="margin-top:18px;font-size:9px;letter-spacing:1.5px;opacity:.8;">MEMBERSHIP IDENTIFICATION ONLY · NOT A PAYMENT OR ATM CARD</div>
    </div>
    <h3 style="margin-top:24px;">Card delivery progress</h3>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:10px;">
      ${cardStages.map((stage, i) => `<div class="card" style="padding:12px;border:1px solid ${i <= cardIndex ? '#d9a441' : '#e8dcc9'};background:${i === cardIndex ? '#fff3d8' : '#fffdf8'};"><div style="font-weight:800;color:${i <= cardIndex ? '#8f1d16' : '#7a6a5f'};">${i < cardIndex ? '✓ ' : (i === cardIndex ? '● ' : '○ ')}${esc(stage.label)}</div><div class="small muted">${esc(stage.detail)}</div></div>`).join('')}
    </div>
    <p><strong>Current card status:</strong> <span class="badge">${esc(cardStages[cardIndex].label)}</span></p>
    ${row.membership_card_note ? '<p><strong>Update:</strong> '+esc(row.membership_card_note)+'</p>' : ''}
    ${row.tracking_number ? '<p><strong>Package tracking number:</strong> <span class="mono">'+esc(row.tracking_number)+'</span></p>' : ''}
    ${row.tracking_eta ? '<p><strong>Estimated delivery:</strong> '+esc(row.tracking_eta)+'</p>' : ''}
  </div>`;
    const steps = [
      ['1','Signup received','We received your details.'],
      ['2','Review', row.status==='pending' ? 'Your signup is being reviewed.' : (row.status==='waiting' ? 'We need a little more time.' : (row.status==='approved' ? 'Approved.' : 'Reviewed.'))],
      ['3','Gift', row.gift_path ? 'Your gift is ready to view.' : 'Your gift will appear here when ready.']
    ].map(x=>`<div class="card"><span class="step-num">${x[0]}</span><h3>${esc(x[1])}</h3><p>${esc(x[2])}</p></div>`).join('');
    const gift = row.gift_path
      ? `<div class="panel"><h2>Your gift</h2>${row.gift_note ? '<p>'+esc(row.gift_note)+'</p>' : ''}<p><a class="btn btn-gold" href="/account/gift">Open gift</a></p></div>`
      : `<div class="panel"><h2>Your gift</h2><p class="muted">No gift uploaded yet. When your gift is ready, it will appear here.</p></div>`;
    const body = `
<section class="section"><div class="wrap">
  <p class="eyebrow eyebrow-dark">Family dashboard</p>
  <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap;">
    <div>
      <h1>Welcome, ${esc(row.name||'friend')}</h1>
      <p class="lead">Track your signup and gift in one place.</p>
    </div>
    <form method="post" action="/account/logout"><button class="btn btn-outline btn-sm" type="submit">Log out</button></form>
  </div>
  ${ctx.query.welcome==='1' ? '<div class="notice"><strong>Welcome! Your account is ready.</strong><p>Your signup code is: <span class="mono" style="font-size:1.1rem;">'+esc(row.ref)+'</span></p><p>Save this code and your password. You can log in anytime to check your dashboard.</p></div>' : ''}
  ${ctx.query.pw==='1' ? '<div class="notice"><strong>Password updated.</strong></div>' : ''}

  <div class="panel track-panel">
    <div>
      <h2>Your status</h2>
      <p><span class="${statusClass}">${esc(statusLabel)}</span></p>
      <p class="muted">Signup code: <span class="mono">${esc(row.ref)}</span></p>
      ${row.status==='approved' && row.verify_code ? '<p><strong>Verification code:</strong> <span class="mono">'+esc(row.verify_code)+'</span></p>' : '<p class="muted">If approved, your verification code will appear here.</p>'}
    </div>
    <div>
      <p><strong>Name</strong><br>${esc(row.name||'-')}</p>
      <p><strong>Phone</strong><br>${esc(row.phone||'-')}</p>
      <p><strong>City / Country</strong><br>${esc((row.city||'-') + ' / ' + (row.country||'-'))}</p>
    </div>
  </div>

  <div class="grid">${steps}</div>

  <div class="panel">
    <h2>Your sharing progress</h2>
    <p class="muted">Don?t keep it to yourself ? share your unique link with family and friends so they can sign up too. Share for a chance to win big gift delivery to your door, step by step. When people sign up with your code, your progress grows.</p>
    <p><strong>Your level:</strong> <span class="badge">${esc(level)}</span></p>
    <p><strong>People you brought:</strong> ${esc(String(refCount))}</p>
    <p class="muted">${esc(nextLevel)}</p>
    <div style="margin:10px 0;">
      <div style="background:#f1e3c8;border-radius:999px;overflow:hidden;height:12px;">
        <div style="height:12px;width:${Math.min(100, Math.round((refCount/10)*100))}%;background:linear-gradient(90deg,#c98a1e,#7a1f16);"></div>
      </div>
      <div class="small" style="display:flex;justify-content:space-between;margin-top:6px;"><span>Beginner</span><span>Task collector</span><span>Professional</span></div>
    </div>
    <label>Your unique link</label>
    <input type="text" readonly value="${esc(shareLink)}">
    <div class="form-actions" style="margin-top:10px;">
      <a class="btn btn-sm" href="https://wa.me/?text=${encodeURIComponent('Join Little Lantern Gifting Cargo and check your gift progress: ' + shareLink)}" target="_blank" rel="noopener">Share link</a>
    </div>
    <p class="small muted" style="margin-top:8px;">Share this with family and friends. Their signup should include your code: <span class="mono">${esc(row.ref)}</span></p>
  </div>

  ${membershipCard}

  ${gift}

  <div class="panel">
    <h2>Shipment / tracking</h2>
    ${(row.tracking_number || row.tracking_status || row.cargo_type || row.destination || row.shipment_weight) ? `
      <p><strong>Tracking number:</strong> <span class="mono">${esc(row.tracking_number || 'Not set yet')}</span></p>
      <p><strong>Status:</strong> ${esc(row.tracking_status || row.status || 'Pending')}</p>
      <p><strong>Cargo type:</strong> ${esc(row.cargo_type || 'Not set yet')}</p>
      <p><strong>Carrier:</strong> ${esc(row.tracking_carrier || 'Not set yet')}</p>
      <p><strong>Destination:</strong> ${esc(row.destination || row.city || 'Not set yet')}</p>
      <p><strong>Weight:</strong> ${esc(row.shipment_weight || 'Not set yet')}</p>
      <p><strong>ETA:</strong> ${esc(row.tracking_eta || 'Not set yet')}</p>
      ${row.tracking_link ? '<p><a class="btn btn-sm" href="'+esc(row.tracking_link)+'" target="_blank" rel="noopener">Track shipment</a></p>' : ''}
      ${row.tracking_note ? '<p><strong>Update:</strong> '+esc(row.tracking_note)+'</p>' : ''}
    ` : '<p class="muted">No shipment records yet. When your gift is shipped, tracking details will appear here.</p>'}
  </div>

  <div class="panel">
    <h2>Invoice / payment</h2>
    <p><strong>Charges:</strong> ${esc(row.charges || 'No charges')}</p>
    <p><strong>Payment status:</strong> ${esc(row.payment_status || 'Not applicable (free gift)')}</p>
    ${row.invoice_note ? '<p><strong>Note:</strong> '+esc(row.invoice_note)+'</p>' : '<p class="muted">No invoice/payment history yet.</p>'}
  </div>

  <div class="panel">
    <h2>Delivery details</h2>
    <p><strong>Delivery date:</strong> ${esc(row.delivery_date || 'Not set yet')}</p>
    <p><strong>Location:</strong> ${esc(row.delivery_location || 'Not set yet')}</p>
    ${row.delivery_note ? '<p><strong>Note:</strong> ' + esc(row.delivery_note) + '</p>' : '<p class="muted">Delivery details will appear here when available.</p>'}
  </div>

  <div class="panel">
    <h2>Delivery identification</h2>
    <p class="muted">If you are approved/qualified, submit your preferred means of identification. We use it only to confirm delivery.</p>
    <form method="post" action="/account/id">
      <label for="id_type">Preferred ID type</label>
      <select id="id_type" name="id_type">
        ${['','National ID','Passport','Driver\'s license','Voter card','Other'].map(v=>'<option value="'+esc(v)+'"'+(String(row.id_type||'')===v?' selected':'')+'>'+(v||'Select')+'</option>').join('')}
      </select>
      <label for="id_value">ID number / details</label>
      <input id="id_value" name="id_value" type="text" maxlength="120" value="${esc(row.id_value||'')}" placeholder="Enter ID number">
      <div class="form-actions"><button class="btn" type="submit">Save identification</button></div>
    </form>
  </div>
  <div class="notice"><strong>Important:</strong> Come back and log in to check if you are approved and qualified. If approved, submit your preferred means of identification here so we can confirm delivery.<br>If you have any problem retrieving your details, kindly contact our customer support. <a class="btn btn-sm" href="/support">Contact support</a><br><strong>There is nothing to pay ? ever.</strong></div>

  <div class="panel">
    <h2>Profile details</h2>
    ${ctx.query.profile==='1' ? '<p class="notice"><strong>Profile updated.</strong></p>' : ''}
    <form method="post" action="/account/profile">
      <label>Full name</label><input name="name" type="text" value="${esc(row.name||'')}">
      <label>Phone</label><input name="phone" type="text" value="${esc(row.phone||'')}">
      <label>Email</label><input name="email" type="email" value="${esc(row.email||'')}">
      <label>City</label><input name="city" type="text" value="${esc(row.city||'')}">
      <div class="form-actions"><button class="btn btn-sm" type="submit">Save profile</button></div>
    </form>
  </div>

  <div class="panel">
    <h2>Change password</h2>
    <form method="post" action="/account/password">
      <label for="new_password">New password</label>
      <input id="new_password" name="new_password" type="password" minlength="6" required>
      <div class="form-actions"><button class="btn btn-sm" type="submit">Save new password</button></div>
    </form>
  </div>
</div></section>`;
    sendHtml(ctx.res, 200, layout({ locale: ctx.locale, t: ctx.t, body, langLinks: ctx.langLinks, active: 'signup' }));
  });

  router.post('/account/logout', async (ctx) => {
    ctx.res.appendHeader('Set-Cookie', 'll_user=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    redirect(ctx.res, '/signup/login');
  });

  router.post('/account/profile', async (ctx) => {
    const raw = (ctx.cookies && ctx.cookies.ll_user) || '';
    let ref=''; let key=''; try { const s2 = Buffer.from(raw, 'base64url').toString('utf8'); const parts=s2.split(':'); ref=parts[0]||''; key=parts[1]||''; } catch {}
    const row = ref ? db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref) : null;
    const ok = row && ((row.password_hash && key === String(row.password_hash).slice(0,16)) || (!row.password_hash && key === String(row.phone||'')));
    if (!ok) return redirect(ctx.res, '/signup/login');
    if (!row.email_verified_at) return redirect(ctx.res, '/signup/login?err=email');
    if (!(row.approved_at || row.status === 'approved' || row.status === 'delivered')) return redirect(ctx.res, '/signup/login?err=approval');
    const form = parseForm(await readBody(ctx.req, 32*1024));
    const name = String(form.name||'').trim().slice(0,120);
    const phone = String(form.phone||'').trim().slice(0,60);
    const email = String(form.email||'').trim().toLowerCase().slice(0,200);
    const city = String(form.city||'').trim().slice(0,120);
    const emailChanged = Boolean(email && email !== String(row.email || '').toLowerCase());
    if (emailChanged && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return redirect(ctx.res, '/account?email=invalid');
    if (emailChanged) {
      const verificationToken = crypto.randomBytes(32).toString('base64url');
      const verificationHash = auth.sha256(verificationToken);
      const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      db.prepare('UPDATE signups SET name=?, phone=?, email=?, city=?, email_verified_at=NULL, email_verify_token_hash=?, email_verify_expires_at=?, email_verify_sent_at=NULL, updated_at=? WHERE id=?')
        .run(name||row.name, phone||row.phone, email, city||row.city||null, verificationHash, verificationExpires, now(), row.id);
      const baseUrl = (process.env.BASE_URL || (ctx.req.headers.host ? 'https://' + ctx.req.headers.host : '')).replace(/\/+$/, '');
      const verifyUrl = baseUrl + '/signup/verify?token=' + encodeURIComponent(verificationToken);
      const emailResult = await mailer.sendTransactional({
        to: email,
        subject: 'Verify your new Little Lantern Gifting Cargo email address',
        text: ['Hello ' + (name || row.name || 'member') + ',', '', 'You changed the email address on your Little Lantern Gifting Cargo membership. Verify this new address using the link below (valid for 24 hours):', verifyUrl].join('\n'),
        html: '<p>Hello ' + esc(name || row.name || 'member') + ',</p><p>Verify your new email address using the link below. It is valid for 24 hours.</p><p><a href="' + esc(verifyUrl) + '">Verify my email</a></p>'
      });
      if (emailResult.ok) db.prepare('UPDATE signups SET email_verify_sent_at=? WHERE id=?').run(now(), row.id);
      return redirect(ctx.res, '/signup/login?err=email');
    }
    db.prepare('UPDATE signups SET name=?, phone=?, email=?, city=?, updated_at=? WHERE id=?').run(name||row.name, phone||row.phone, email||row.email, city||row.city||null, now(), row.id);
    // Refresh the session cookie after profile changes.
    const token = Buffer.from(row.ref + ':' + (row.password_hash ? String(row.password_hash).slice(0,16) : (phone || row.phone))).toString('base64url');
    ctx.res.appendHeader('Set-Cookie', 'll_user=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
    redirect(ctx.res, '/account?profile=1');
  });

  router.post('/account/password', async (ctx) => {
    const raw = (ctx.cookies && ctx.cookies.ll_user) || '';
    let ref=''; let key=''; try { const s2 = Buffer.from(raw, 'base64url').toString('utf8'); const parts=s2.split(':'); ref=parts[0]||''; key=parts[1]||''; } catch {}
    const row = ref ? db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref) : null;
    const ok = row && ((row.password_hash && key === String(row.password_hash).slice(0,16)) || (!row.password_hash && key === String(row.phone||'')));
    if (!ok) return redirect(ctx.res, '/signup/login');
    if (!row.email_verified_at) return redirect(ctx.res, '/signup/login?err=email');
    if (!(row.approved_at || row.status === 'approved' || row.status === 'delivered')) return redirect(ctx.res, '/signup/login?err=approval');
    const form = parseForm(await readBody(ctx.req, 16*1024));
    const newPass = String(form.new_password||'');
    if (newPass.length < 6) return redirect(ctx.res, '/account?err=pass');
    const pw = auth.hashPassword(newPass);
    db.prepare('UPDATE signups SET password_salt=?, password_hash=?, updated_at=? WHERE id=?').run(pw.salt, pw.hash, now(), row.id);
    const token = Buffer.from(row.ref + ':' + (pw.hash||'').slice(0,16)).toString('base64url');
    ctx.res.appendHeader('Set-Cookie', 'll_user=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
    redirect(ctx.res, '/account?pw=1');
  });

  router.post('/account/id', async (ctx) => {
    const raw = (ctx.cookies && ctx.cookies.ll_user) || '';
    let ref=''; let key='';
    try { const s2 = Buffer.from(raw, 'base64url').toString('utf8'); const parts=s2.split(':'); ref=parts[0]||''; key=parts[1]||''; } catch {}
    const row = ref ? db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref) : null;
    const ok = row && ((row.password_hash && key === String(row.password_hash).slice(0,16)) || (!row.password_hash && key === String(row.phone||'')));
    if (!ok) return redirect(ctx.res, '/signup/login');
    if (!row.email_verified_at) return redirect(ctx.res, '/signup/login?err=email');
    if (!(row.approved_at || row.status === 'approved' || row.status === 'delivered')) return redirect(ctx.res, '/signup/login?err=approval');
    const form = parseForm(await readBody(ctx.req, 16*1024));
    const idType = String(form.id_type||'').trim().slice(0,60);
    const idValue = String(form.id_value||'').trim().slice(0,120);
    db.prepare('UPDATE signups SET id_type=?, id_value=?, updated_at=? WHERE id=?').run(idType||null, idValue||null, now(), row.id);
    redirect(ctx.res, '/account?saved=1');
  });

  router.get('/account/gift', (ctx) => {
    const raw = (ctx.cookies && ctx.cookies.ll_user) || '';
    let ref=''; let key='';
    try { const s2 = Buffer.from(raw, 'base64url').toString('utf8'); const parts=s2.split(':'); ref=parts[0]||''; key=parts[1]||''; } catch {}
    const row = ref ? db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref) : null;
    const ok = row && ((row.password_hash && key === String(row.password_hash).slice(0,16)) || (!row.password_hash && key === String(row.phone||'')));
    if (!ok || !row.email_verified_at || !(row.approved_at || row.status === 'approved' || row.status === 'delivered') || !row.gift_path) return redirect(ctx.res, '/signup/login');
    const p = require('node:path');
    const fs = require('node:fs');
    const safe = p.basename(row.gift_path);
    const full = p.join(GIFT_DIR, safe);
    if (!fs.existsSync(full)) return redirect(ctx.res, '/account');
    return sendFile(ctx.res, full);
  });

  router.post('/signup', async (ctx) => {
    const form = parseForm(await readBody(ctx.req, 64 * 1024));
    if (form.website) return redirect(ctx.res, '/signup?sent=1');
    const open = (function(){ try { return (require('./db').getDb().prepare("SELECT value FROM settings WHERE key='signups_open'").get() || {}).value !== '0'; } catch { return true; } })();
    if (!open) return redirect(ctx.res, '/signup');
    const name = String(form.name||'').trim().slice(0,120);
    const phone = String(form.phone||'').trim().slice(0,60);
    const email = String(form.email||'').trim().toLowerCase().slice(0,200);
    const city = String(form.city||'').trim().slice(0,120);
    const country = String(form.country||'').trim().slice(0,10);
    const password = String(form.password||'');
    if (!name || !phone || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 6) return redirect(ctx.res, '/signup?err=1');
    const ref = 'SU-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const ts = now();
    const pw = auth.hashPassword(password);
    const verificationToken = crypto.randomBytes(32).toString('base64url');
    const verificationHash = auth.sha256(verificationToken);
    const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const refBy = String(form.ref_code || form.ref || ctx.query.ref || '').trim().toUpperCase().slice(0,40) || null;
    db.prepare(`INSERT INTO signups (ref,name,phone,email,city,country,locale,status,created_at,updated_at,password_salt,password_hash,ref_code,email_verify_token_hash,email_verify_expires_at,membership_card_status) VALUES (?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,'signup')`)
      .run(ref,name,phone,email,city||null,country||null,ctx.locale,ts,ts,pw.salt,pw.hash,refBy,verificationHash,verificationExpires);
    const verificationUrl = (process.env.BASE_URL || (ctx.req.headers.host ? 'https://' + ctx.req.headers.host : '')).replace(/\/+$/,'') + '/signup/verify?token=' + encodeURIComponent(verificationToken);
    const emailResult = await mailer.sendTransactional({
      to: email,
      subject: 'Verify your Little Lantern Gifting Cargo membership email',
      text: ['Hello ' + name + ',', '', 'Please verify your email address to continue your Little Lantern Gifting Cargo membership registration. This link expires in 24 hours:', verificationUrl, '', 'Your signup code is ' + ref + '. Keep it private.'].join('\n'),
      html: '<p>Hello ' + esc(name) + ',</p><p>Please verify your email address to continue your Little Lantern Gifting Cargo membership registration. This link expires in 24 hours.</p><p><a href="' + esc(verificationUrl) + '">Verify my email</a></p><p>Your signup code is <strong>' + esc(ref) + '</strong>.</p>'
    });
    if (emailResult.ok) db.prepare('UPDATE signups SET email_verify_sent_at=? WHERE ref=?').run(now(), ref);
    await telegram.sendMessage('<b>New membership signup (pending)</b>\nCode: <code>' + telegram.escapeHtml(ref) + '</code>\nName: ' + telegram.escapeHtml(name) + '\nPhone: ' + telegram.escapeHtml(phone) + '\nEmail: ' + telegram.escapeHtml(email) + '\nCity: ' + telegram.escapeHtml(city||'-') + '\nCountry: ' + telegram.escapeHtml(country||'-') + '\nBrought by / ref: <code>' + telegram.escapeHtml(refBy || '-') + '</code>\nEmail verification email: ' + (emailResult.ok ? 'sent' : 'not configured / failed') + '\n\nChoose an action:', {
      replyMarkup: {
        inline_keyboard: [
          [{ text: '✅ Approve', callback_data: 'signup:approve:' + ref }, { text: '⏳ Waiting', callback_data: 'signup:wait:' + ref }],
          [{ text: '❌ Deny', callback_data: 'signup:deny:' + ref }, { text: '📋 Pending list', callback_data: 'signup:list' }],
          [{ text: '📦 Card: Pending', callback_data: 'card:pending:' + ref }, { text: '🚚 Card: In Route', callback_data: 'card:in_route:' + ref }],
          [{ text: '✅ Card: Delivered', callback_data: 'card:delivered:' + ref }],
          [{ text: '✖ Cancel / Minimise', callback_data: 'admin:cancel' }]
        ]
      }
    });
    redirect(ctx.res, '/signup?sent=1&ref=' + encodeURIComponent(ref) + (emailResult.ok ? '' : '&mail=setup'));
  });

  router.post('/support', async (ctx) => {
    const form = parseForm(await readBody(ctx.req, 64 * 1024));

    // Honeypot: a real person never fills a hidden "website" field.
    if (form.website) return redirect(ctx.res, '/support?sent=1');

    const message = String(form.message || '').trim().slice(0, 4000);
    if (!message) return redirect(ctx.res, '/support?err=1');

    const name = String(form.name || '').trim().slice(0, 120);
    const email = String(form.email || '').trim().slice(0, 200);
    const phone = String(form.phone || '').trim().slice(0, 40);
    const subject = String(form.subject || '').trim().slice(0, 160);

    db.prepare(
      `INSERT INTO support_messages (name, email, message, locale, channel, handle, direction, status, created_at)
       VALUES (?, ?, ?, ?, 'web', ?, 'in', 'new', ?)`
    ).run(
      name || null,
      email || null,
      subject ? `[${subject}] ${message}` : message,
      ctx.locale,
      phone || email || null,
      now()
    );

    const replyLink = phone
      ? whatsapp.chatLink(phone, `Hello ${name || ''}`.trim() + ', thank you for your message.')
      : whatsapp.chatLink();

    await telegram.notify(
      `<b>New support message</b>\n` +
        `Name: ${telegram.escapeHtml(name || 'â€”')}\n` +
        `Phone: ${telegram.escapeHtml(phone || 'â€”')}\n` +
        `Email: ${telegram.escapeHtml(email || 'â€”')}\n` +
        `Locale: ${telegram.escapeHtml(ctx.locale)}\n\n` +
        telegram.escapeHtml(message.slice(0, 1200)) +
        (replyLink ? `\n\n<a href="${replyLink}">Reply on WhatsApp</a>` : '')
    );

    redirect(ctx.res, '/support?sent=1');
  });
}

module.exports = { register, listDestinations, getDestination, countryBlurb };

