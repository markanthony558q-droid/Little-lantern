'use strict';

/**
 * End-to-end smoke test. Run against a live server:
 *
 *   node scripts/smoke-test.js
 *   node scripts/smoke-test.js http://localhost:3000
 *
 * It exercises the real HTTP surface: locales, auth, CSRF, claim links,
 * multipart upload, the public gallery and the audit log.
 * Requires ADMIN_EMAIL / ADMIN_PASSWORD to match an existing admin.
 */

const BASE = (process.argv[2] || process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
const EMAIL = process.env.ADMIN_EMAIL || 'admin@littlelantern.local';
const PASSWORD = process.env.ADMIN_PASSWORD || '';

let passed = 0;
let failed = 0;

function check(name, condition, extra = '') {
  if (condition) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function jar() {
  const store = new Map();
  return {
    header() {
      return [...store.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    absorb(res) {
      const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const c of cookies) {
        const [pair] = c.split(';');
        const idx = pair.indexOf('=');
        if (idx > 0) store.set(pair.slice(0, idx), pair.slice(idx + 1));
      }
    }
  };
}

async function main() {
  const cookies = jar();

  console.log(`\nSmoke test → ${BASE}\n`);

  /* ---------- public ---------- */
  let res = await fetch(`${BASE}/`);
  const home = await res.text();
  check('GET / returns 200', res.status === 200, String(res.status));
  check('home renders brand', home.includes('Little Lantern'));
  check('no-fee promise present', home.includes('nothing to pay') || home.includes('Nothing to pay'));

  res = await fetch(`${BASE}/`, { headers: { 'cf-ipcountry': 'TH' } });
  const th = await res.text();
  check('country TH auto-selects Thai', th.includes('การ์ดปีใหม่ฟรี'), 'Thai hero text missing');

  res = await fetch(`${BASE}/?lang=my`);
  const my = await res.text();
  check('?lang=my renders Burmese', my.includes('အခမဲ့ နှစ်သစ်ကူး ကတ်'));

  res = await fetch(`${BASE}/?lang=id`);
  const id = await res.text();
  check('?lang=id renders Indonesian', id.includes('Berbagi kembali, satu keluarga pada satu waktu.'));

  res = await fetch(`${BASE}/assets/styles.css`);
  check('stylesheet served', res.status === 200 && (res.headers.get('content-type') || '').includes('text/css'));

  res = await fetch(`${BASE}/destinations`);
  const dest = await res.text();
  check('destinations index 200', res.status === 200);
  check('four seeded countries listed', ['Thailand', 'Malaysia', 'Myanmar', 'Indonesia'].every((c) => dest.includes(c)));

  res = await fetch(`${BASE}/destinations/th`);
  check('country page th 200', res.status === 200 && (await res.text()).includes('Bangkok'));

  res = await fetch(`${BASE}/healthz`);
  check('healthz', res.status === 200);

  /* ---------- member email signup + login ---------- */
  const memberCookies = jar();
  const memberEmail = `smoke-${Date.now()}@example.com`;
  const memberPassword = 'SmokeMember2026!';

  res = await fetch(`${BASE}/signup`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      name: 'Smoke Test Member',
      phone: '+66900000000',
      email: memberEmail,
      city: 'Bangkok',
      country: 'TH',
      password: memberPassword
    })
  });
  memberCookies.absorb(res);
  check('member signup with email succeeds', res.status === 303 && (res.headers.get('location') || '').includes('/account'), String(res.status));

  res = await fetch(`${BASE}/account`, { headers: { cookie: memberCookies.header() } });
  const memberDash = await res.text();
  check('member dashboard opens after signup', res.status === 200 && memberDash.includes('Smoke Test Member'));
  check('dashboard shows login email', memberDash.includes(memberEmail));
  const memberRef = (memberDash.match(/Reference code: <span class="mono">(SU-[A-Z0-9]{6})<\/span>/) || [])[1];
  check('signup reference code present', Boolean(memberRef));

  const loginCookies = jar();
  res = await fetch(`${BASE}/signup/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: memberEmail, password: memberPassword })
  });
  loginCookies.absorb(res);
  check('member logs in with email + password', res.status === 303 && (res.headers.get('location') || '') === '/account', res.headers.get('location') || '');

  res = await fetch(`${BASE}/account`, { headers: { cookie: loginCookies.header() } });
  check('email login reaches dashboard', res.status === 200 && (await res.text()).includes('Smoke Test Member'));

  res = await fetch(`${BASE}/signup`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      name: 'Duplicate Email',
      phone: '+66900000001',
      email: memberEmail,
      city: 'Bangkok',
      country: 'TH',
      password: memberPassword
    })
  });
  check('duplicate email rejected', res.status === 303 && (res.headers.get('location') || '').includes('err=duplicate'));

  res = await fetch(`${BASE}/signup/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ref: memberRef || 'SU-NOPE00', password: memberPassword })
  });
  check('legacy signup-code login still works', res.status === 303 && (res.headers.get('location') || '') === '/account');

  /* ---------- auth ---------- */
  res = await fetch(`${BASE}/admin`, { redirect: 'manual', headers: { cookie: cookies.header() } });
  check('anonymous /admin redirects', res.status === 303 && (res.headers.get('location') || '').includes('/admin/login'));

  res = await fetch(`${BASE}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: EMAIL, password: 'definitely-wrong' })
  });
  check('wrong password rejected', res.status === 401, String(res.status));

  res = await fetch(`${BASE}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: EMAIL, password: PASSWORD })
  });
  cookies.absorb(res);
  check('correct password logs in', res.status === 303, String(res.status));

  res = await fetch(`${BASE}/admin`, { headers: { cookie: cookies.header() } });
  const dash = await res.text();
  check('dashboard reachable', res.status === 200 && dash.includes('Dashboard'));

  const csrf = (/_csrf" value="([^"]+)"/.exec(dash) || [])[1];
  check('csrf token present', Boolean(csrf));

  /* ---------- CSRF rejection ---------- */
  res = await fetch(`${BASE}/admin/claims`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookies.header(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: 'not-the-token', destination_id: '1' })
  });
  check('bad CSRF rejected', (res.headers.get('location') || '').includes('CSRF'), res.headers.get('location') || '');

  /* ---------- create claim ---------- */
  res = await fetch(`${BASE}/admin/claims`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookies.header(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf, destination_id: '1', family_name: '', city: '' })
  });
  const claimLocation = res.headers.get('location') || '';
  check('claim created', res.status === 303 && /\/admin\/claims\/\d+/.test(claimLocation), claimLocation);

  const claimId = (/\/admin\/claims\/(\d+)/.exec(claimLocation) || [])[1];
  res = await fetch(`${BASE}/admin/claims/${claimId}`, { headers: { cookie: cookies.header() } });
  const detail = await res.text();

  const claimLink = (/class="copybox">([^<]+)</.exec(detail) || [])[1];
  check('private claim link shown', Boolean(claimLink && claimLink.includes('/g/')), claimLink || 'none');

  const claimRef = (/<h1>(LL-[A-Z0-9-]+)/.exec(detail) || [])[1];
  check('claim reference present', Boolean(claimRef), claimRef || 'none');

  /* ---------- claim page as the family ---------- */
  res = await fetch(claimLink);
  const claimPage = await res.text();
  check('claim page loads', res.status === 200 && claimPage.includes('reserved for you'));

  res = await fetch(`${BASE}/g/not-a-real-token`);
  check('invalid token handled', res.status === 404, String(res.status));

  const claimPath = new URL(claimLink).pathname;
  res = await fetch(`${BASE}${claimPath}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ family_name: 'Dara Sok', phone: '+855123456789', city: 'Yangon', locale: 'en' })
  });
  check('family details saved', res.status === 303, String(res.status));

  res = await fetch(`${BASE}${claimPath}`);
  const claimed = await res.text();
  check('details appear on claim page', claimed.includes('Dara Sok'));
  check('status advanced to claimed', claimed.includes('Details received'));

  /* ---------- gift upload (multipart) ---------- */
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );

  const form = new FormData();
  form.append('_csrf', csrf);
  form.append('gift_note', 'Happy New Year from England');
  form.append('file', new Blob([png], { type: 'image/png' }), 'card.png');

  res = await fetch(`${BASE}/admin/claims/${claimId}/gift`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookies.header() },
    body: form
  });
  check('gift upload accepted', res.status === 303, String(res.status));

  res = await fetch(`${BASE}${claimPath}/card`);
  check('card served to the family', res.status === 200 && res.headers.get('content-type') === 'image/png');

  res = await fetch(`${BASE}${claimPath}`);
  const withCard = await res.text();
  check('claim page shows the card', withCard.includes('/card') && withCard.includes('Happy New Year'));

  /* ---------- locale of a reserved card ---------- */
  res = await fetch(`${BASE}/admin/claims`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookies.header(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf, destination_id: '1', locale: 'th' })
  });
  const thLocation = res.headers.get('location') || '';
  res = await fetch(`${BASE}${thLocation.replace(/^https?:\/\/[^/]+/, '')}`, { headers: { cookie: cookies.header() } });
  const thDetail = await res.text();
  const thLink = (/class="copybox">([^<]+)</.exec(thDetail) || [])[1];

  res = await fetch(thLink);
  const thClaim = await res.text();
  check('reserved card opens in its own language', thClaim.includes('มีการ์ดจองไว้สำหรับคุณ'), 'Thai claim page expected');

  res = await fetch(`${thLink}?lang=en`);
  const thClaimEn = await res.text();
  check('language switcher overrides the reservation', thClaimEn.includes('reserved for you'));

  /* ---------- support ---------- */
  res = await fetch(`${BASE}/support`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'Test', email: 'test@example.com', subject: 'Hi', message: 'Is this real?' })
  });
  check('support message accepted', res.status === 303);

  res = await fetch(`${BASE}/admin/messages`, { headers: { cookie: cookies.header() } });
  const messages = await res.text();
  check('message visible in admin', messages.includes('Is this real?'));

  /* ---------- audit ---------- */
  res = await fetch(`${BASE}/admin/audit`, { headers: { cookie: cookies.header() } });
  const auditHtml = await res.text();
  check('audit log records actions', auditHtml.includes('claim.create') && auditHtml.includes('claim.gift'));

  /* ---------- headers ---------- */
  res = await fetch(`${BASE}/`);
  check('CSP header set', Boolean(res.headers.get('content-security-policy')));
  check('nosniff set', res.headers.get('x-content-type-options') === 'nosniff');

  /* ---------- admin edit of translations ---------- */
  res = await fetch(`${BASE}/admin/destinations/1`, { headers: { cookie: cookies.header() } });
  check('destination editor loads', res.status === 200 && (await res.text()).includes('Save translations'));

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Smoke test crashed:', err);
  process.exit(1);
});
