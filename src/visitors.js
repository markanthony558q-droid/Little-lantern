'use strict';

/**
 * Visitor pings.
 *
 * On a normal page view we record roughly where the request came from and
 * tell the office about it on Telegram. Two honest limits, stated up front:
 *
 *   1. An IP address gives country / city / network — never a person's name.
 *      We only fill in a name when the visitor gives us one themselves.
 *   2. This is personal data. It is stored for 90 days, shown only to
 *      signed-in staff, never sold, and can be switched off with
 *      VISITOR_PINGS=0. We honour Do Not Track.
 */

const crypto = require('node:crypto');

const { db, now } = require('./db');
const telegram = require('./telegram');

const PINGS = String(process.env.VISITOR_PINGS ?? '1') !== '0';
const GEO = String(process.env.VISITOR_GEO ?? '1') !== '0';
const VISITOR_COOKIE = 'll_vid';
const RETENTION_DAYS = 90;

const BOT_UA =
  /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|whatsapp|telegrambot|discordbot|curl|wget|python-requests|headless|lighthouse|pingdom|uptime|monitor/i;

const SKIP_PREFIX = ['/admin', '/assets', '/healthz', '/telegram', '/webhooks', '/favicon', '/robots.txt'];

const COUNTRY_NAMES = {
  TH: 'Thailand', MY: 'Malaysia', MM: 'Myanmar', ID: 'Indonesia',
  SG: 'Singapore', VN: 'Vietnam', KH: 'Cambodia', LA: 'Laos', PH: 'Philippines',
  IN: 'India', CN: 'China', HK: 'Hong Kong', TW: 'Taiwan', JP: 'Japan', KR: 'South Korea',
  AU: 'Australia', NZ: 'New Zealand', GB: 'United Kingdom', IE: 'Ireland',
  US: 'United States', CA: 'Canada', DE: 'Germany', FR: 'France', NL: 'Netherlands',
  ES: 'Spain', IT: 'Italy', SE: 'Sweden', NO: 'Norway', DK: 'Denmark', FI: 'Finland',
  CH: 'Switzerland', AT: 'Austria', BE: 'Belgium', PT: 'Portugal', PL: 'Poland',
  AE: 'United Arab Emirates', SA: 'Saudi Arabia', QA: 'Qatar', IL: 'Israel',
  TR: 'Turkey', RU: 'Russia', UA: 'Ukraine', ZA: 'South Africa', NG: 'Nigeria',
  KE: 'Kenya', EG: 'Egypt', BR: 'Brazil', MX: 'Mexico', AR: 'Argentina', CL: 'Chile'
};

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function flagOf(code) {
  if (!code || !/^[A-Z]{2}$/.test(code)) return '🌐';
  return String.fromCodePoint(
    ...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)
  );
}

function countryName(code) {
  if (!code) return 'Unknown';
  return COUNTRY_NAMES[code] || code;
}

function isPrivate(ip) {
  if (!ip) return true;
  const v = String(ip).replace(/^::ffff:/, '');
  if (v === '::1' || v === 'localhost') return true;
  if (/^10\./.test(v)) return true;
  if (/^192\.168\./.test(v)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(v)) return true;
  if (/^127\./.test(v)) return true;
  if (/^169\.254\./.test(v)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(v)) return true;
  if (/^fe80:/i.test(v)) return true;
  return false;
}

function deviceOf(ua) {
  const s = String(ua || '');
  const os = /Android/i.test(s)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(s)
      ? 'iOS'
      : /Windows/i.test(s)
        ? 'Windows'
        : /Mac OS X/i.test(s)
          ? 'macOS'
          : /Linux/i.test(s)
            ? 'Linux'
            : 'Unknown device';

  const app = /Edg\//i.test(s)
    ? 'Edge'
    : /OPR\/|Opera/i.test(s)
      ? 'Opera'
      : /Firefox\//i.test(s)
        ? 'Firefox'
        : /Chrome\//i.test(s)
          ? 'Chrome'
          : /Safari\//i.test(s)
            ? 'Safari'
            : 'Browser';

  return `${app} on ${os}`;
}

/* ------------------------------------------------------------------ *
 * Optional geolocation for local development (Cloudflare supplies the
 * country for free in production, so this only runs when we have no
 * cf-ipcountry header and the IP is public).
 * ------------------------------------------------------------------ */

const geoCache = new Map();

async function lookup(ip) {
  if (isPrivate(ip)) {
    return { country_code: null, country_name: 'Local network', city: null, region: null, timezone: null };
  }

  if (!GEO) return { country_code: null, country_name: 'Unknown', city: null, region: null, timezone: null };

  const cached = geoCache.get(ip);
  if (cached && cached.at > Date.now() - 6 * 60 * 60 * 1000) return cached.value;

  try {
    const res = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/json/`, {
      signal: AbortSignal.timeout(1800),
      headers: { accept: 'application/json', 'user-agent': 'LittleLantern/1.0 visitor-ping' }
    });
    if (!res.ok) throw new Error(`geo ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(String(data.reason || 'geo error'));

    const value = {
      country_code: data.country_code || null,
      country_name: data.country_name || countryName(data.country_code),
      city: data.city || null,
      region: data.region || null,
      timezone: data.timezone || null
    };
    geoCache.set(ip, { value, at: Date.now() });
    return value;
  } catch {
    geoCache.set(ip, {
      value: { country_code: null, country_name: 'Unknown', city: null, region: null, timezone: null },
      at: Date.now()
    });
    return geoCache.get(ip).value;
  }
}

/* ------------------------------------------------------------------ *
 * Identify: a random, meaningless id so repeat visits are one person
 * without knowing who they are.
 * ------------------------------------------------------------------ */

function identify(req, res, cookies) {
  const existing = cookies && cookies[VISITOR_COOKIE];
  if (existing && /^[A-Za-z0-9_-]{16,40}$/.test(existing)) return existing;

  const id = crypto.randomBytes(16).toString('base64url');
  if (typeof res.appendHeader === 'function') {
    res.appendHeader('Set-Cookie', `${VISITOR_COOKIE}=${id}; Path=/; Max-Age=15552000; SameSite=Lax`);
  } else {
    res.setHeader('Set-Cookie', `${VISITOR_COOKIE}=${id}; Path=/; Max-Age=15552000; SameSite=Lax`);
  }
  return id;
}

/* ------------------------------------------------------------------ *
 * Record
 * ------------------------------------------------------------------ */

let lastTelegramPing = 0;

function shouldSkip(req, path) {
  if (!PINGS) return true;
  if (req.method !== 'GET') return true;
  if (String(req.headers.dnt || '') === '1') return true;
  if (SKIP_PREFIX.some((p) => path.startsWith(p))) return true;
  if (BOT_UA.test(String(req.headers['user-agent'] || ''))) return true;
  return false;
}

/** Private claim pages carry a credential in the URL, so store a mask. */
function maskPath(path) {
  if (path.startsWith('/g/')) return '/g/<private card>';
  return path;
}

async function record(req, { path, locale, ip, visitorId }) {
  if (shouldSkip(req, path)) return null;

  const safePath = maskPath(path);

  // One row per visitor per page per 20 minutes is plenty for a small site.
  const recent = db
    .prepare(
      `SELECT id FROM visits
        WHERE visitor_id = ? AND path = ? AND created_at > ?
        ORDER BY id DESC LIMIT 1`
    )
    .get(visitorId, safePath, new Date(Date.now() - 20 * 60 * 1000).toISOString());

  if (recent) {
    db.prepare('UPDATE visits SET created_at = ? WHERE id = ?').run(now(), recent.id);
    return null;
  }

  const cfCountry = String(req.headers['cf-ipcountry'] || '').toUpperCase();
  let geo;

  if (/^[A-Z]{2}$/.test(cfCountry)) {
    geo = {
      country_code: cfCountry,
      country_name: countryName(cfCountry),
      city: req.headers['cf-ipcity'] || null,
      region: req.headers['cf-region'] || null,
      timezone: req.headers['cf-timezone'] || null
    };
  } else {
    geo = await lookup(ip);
  }

  const row = {
    visitor_id: visitorId,
    ip: ip || null,
    country_code: geo.country_code,
    country_name: geo.country_name,
    flag: flagOf(geo.country_code),
    city: geo.city,
    region: geo.region,
    timezone: geo.timezone,
    path: safePath,
    referrer: (req.headers.referer || '').slice(0, 300) || null,
    user_agent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
    locale: locale || null
  };

  db.prepare(
    `INSERT INTO visits (visitor_id, ip, country_code, country_name, flag, city, region, timezone,
                         path, referrer, user_agent, locale, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.visitor_id, row.ip, row.country_code, row.country_name, row.flag, row.city, row.region,
    row.timezone, row.path, row.referrer, row.user_agent, row.locale, now()
  );

  // Don't turn the office phone into a slot machine: at most one ping a minute.
  if (Date.now() - lastTelegramPing > 60 * 1000) {
    lastTelegramPing = Date.now();
    const where = [row.city, row.country_name].filter(Boolean).join(', ') || 'Unknown location';
    const refCode = path.startsWith('/g/') ? (path.split('/')[2] || '') : '';
    const msg =
        '<b>?? New visitor</b>\n' +
        (row.flag || '') + ' ' + telegram.escapeHtml(where) + '\n' +
        'IP: <code>' + telegram.escapeHtml(row.ip || '-') + '</code>\n' +
        'Page: <code>' + telegram.escapeHtml(safePath) + '</code>\n' +
        (refCode ? 'Link code: <code>' + telegram.escapeHtml(refCode) + '</code>\n' : '') +
        'Lang: ' + telegram.escapeHtml(row.locale || '-') + ' ? ' + telegram.escapeHtml(deviceOf(row.user_agent));
    const buttons = {
      inline_keyboard: [
        [{ text: '? Open signups', callback_data: 'signup:open' }, { text: '? Close signups', callback_data: 'signup:close' }],
        [{ text: '?? Pending signups', callback_data: 'signup:list' }, { text: '?? Open admin', url: (process.env.BASE_URL || '').replace(/\/+$/,'') + '/admin' }]
      ]
    };
    await telegram.sendMessage(msg, { replyMarkup: buttons }).catch(() => {});
  }

  return row;
}

function purgeOld() {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('DELETE FROM visits WHERE created_at < ?').run(cutoff);
}

module.exports = {
  VISITOR_COOKIE,
  identify,
  record,
  purgeOld,
  lookup,
  flagOf,
  countryName,
  deviceOf,
  maskPath,
  isPrivate
};
