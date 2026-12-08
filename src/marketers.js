'use strict';

const crypto = require('node:crypto');
const { db, now } = require('./db');

/*
 * Marketers are people or organisations the admin invites to share the
 * campaign. Each one gets a unique MK-XXXXXX code and a short link
 * (/m/MK-XXXXXX). Signups that arrive through that link are attributed to
 * the marketer, separately from member-to-member referral codes.
 */

const ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY34679';
const CODE_RE = /^MK-[ACDEFGHJKLMNPQRTUVWXY34679]{6}$/;

function newCode() {
  let out = 'MK-';
  for (let i = 0; i < 6; i++) out += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  return out;
}

function uniqueCode() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const code = newCode();
    const row = db.prepare('SELECT id FROM marketers WHERE code = ?').get(code);
    if (!row) return code;
  }
  // Extremely unlikely, but never hand out a duplicate.
  return 'MK-' + crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 6);
}

function clean(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function normaliseCode(value) {
  return clean(value, 20).toUpperCase();
}

function isMarketerCode(value) {
  return CODE_RE.test(normaliseCode(value));
}

function createMarketer(input = {}) {
  const name = clean(input.name, 120);
  if (!name) throw new Error('Marketer name is required');
  const ts = now();
  const code = uniqueCode();
  const info = db
    .prepare(
      `INSERT INTO marketers (name, email, phone, country, note, code, active, clicks, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`
    )
    .run(
      name,
      clean(input.email, 200) || null,
      clean(input.phone, 60) || null,
      clean(input.country, 40) || null,
      clean(input.note, 1000) || null,
      code,
      ts,
      ts
    );
  return db.prepare('SELECT * FROM marketers WHERE id = ?').get(info.lastInsertRowid);
}

function updateMarketer(id, input = {}) {
  const row = db.prepare('SELECT * FROM marketers WHERE id = ?').get(Number(id));
  if (!row) return null;
  const name = clean(input.name, 120) || row.name;
  const active =
    input.active === undefined ? row.active : input.active === '1' || input.active === 1 ? 1 : 0;
  db.prepare(
    `UPDATE marketers SET name = ?, email = ?, phone = ?, country = ?, note = ?, active = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    name,
    input.email === undefined ? row.email : clean(input.email, 200) || null,
    input.phone === undefined ? row.phone : clean(input.phone, 60) || null,
    input.country === undefined ? row.country : clean(input.country, 40) || null,
    input.note === undefined ? row.note : clean(input.note, 1000) || null,
    active,
    now(),
    row.id
  );
  return db.prepare('SELECT * FROM marketers WHERE id = ?').get(row.id);
}

function getMarketer(id) {
  return db.prepare('SELECT * FROM marketers WHERE id = ?').get(Number(id)) || null;
}

function getByCode(code) {
  const normalised = normaliseCode(code);
  if (!normalised) return null;
  return db.prepare('SELECT * FROM marketers WHERE UPPER(code) = ?').get(normalised) || null;
}

function listMarketers(search = '') {
  const q = clean(search, 120);
  if (!q) {
    return db
      .prepare(
        `SELECT m.*,
                (SELECT COUNT(*) FROM signups s WHERE s.marketer_id = m.id) AS signup_count
           FROM marketers m
          ORDER BY m.active DESC, m.created_at DESC, m.id DESC`
      )
      .all();
  }
  const like = `%${q.replace(/[%_]/g, '')}%`;
  return db
    .prepare(
      `SELECT m.*,
              (SELECT COUNT(*) FROM signups s WHERE s.marketer_id = m.id) AS signup_count
         FROM marketers m
        WHERE m.name LIKE ? OR m.code LIKE ? OR m.email LIKE ? OR m.phone LIKE ?
        ORDER BY m.active DESC, m.created_at DESC, m.id DESC`
    )
    .all(like, like, like, like);
}

function recordClick(id) {
  db.prepare('UPDATE marketers SET clicks = clicks + 1, last_click_at = ? WHERE id = ?').run(now(), Number(id));
}

function signupsFor(marketerId) {
  return db
    .prepare(
      `SELECT id, ref, name, phone, email, city, country, status, created_at
         FROM signups WHERE marketer_id = ? ORDER BY created_at DESC, id DESC`
    )
    .all(Number(marketerId));
}

function statsFor(marketerId) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
         FROM signups WHERE marketer_id = ?`
    )
    .get(Number(marketerId)) || {};
  return {
    total: Number(row.total || 0),
    approved: Number(row.approved || 0),
    delivered: Number(row.delivered || 0),
    pending: Number(row.pending || 0)
  };
}

/*
 * Work out what a referral input points at. Marketers use MK- codes;
 * members share their own SU- code (or legacy values).
 */
function classifyReferral(value) {
  const code = normaliseCode(value);
  if (!code) return { type: null, marketer: null, code: null };
  if (isMarketerCode(code)) {
    const marketer = getByCode(code);
    if (marketer && marketer.active) return { type: 'marketer', marketer, code };
    return { type: 'marketer', marketer: null, code };
  }
  return { type: 'member', marketer: null, code };
}

module.exports = {
  newCode,
  normaliseCode,
  isMarketerCode,
  createMarketer,
  updateMarketer,
  getMarketer,
  getByCode,
  listMarketers,
  recordClick,
  signupsFor,
  statsFor,
  classifyReferral
};
