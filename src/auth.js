'use strict';

const crypto = require('node:crypto');

const SESSION_COOKIE = 'll_sess';
const LANG_COOKIE = 'll_lang';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

/* ---------------------------- passwords ---------------------------- */

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, hashHex) {
  try {
    const expected = Buffer.from(String(hashHex), 'hex');
    const actual = crypto.scryptSync(String(password), String(salt), 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ---------------------------- tokens ------------------------------- */

const newSessionId = () => crypto.randomBytes(32).toString('base64url');
const newCsrf = () => crypto.randomBytes(24).toString('base64url');
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

/* ---------------------------- sessions ----------------------------- */

async function createSession(db, staffId, ip, ua) {
  const id = newSessionId();
  const csrf = newCsrf();
  const expiresAt = Date.now() + SESSION_TTL_MS;

  await db.prepare(
    `INSERT INTO sessions (id, staff_id, csrf, expires_at, ip, ua, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, staffId, csrf, expiresAt, ip || null, ua || null, new Date().toISOString());

  return { id, csrf, expiresAt };
}

async function getSession(db, sessionId) {
  if (!sessionId) return null;
  const row = await db
    .prepare(
      `SELECT s.id, s.csrf, s.expires_at, s.staff_id, st.email, st.role
         FROM sessions s
         JOIN staff st ON st.id = s.staff_id
        WHERE s.id = ?`
    )
    .get(sessionId);

  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    await destroySession(db, sessionId);
    return null;
  }
  return row;
}

async function destroySession(db, sessionId) {
  if (!sessionId) return;
  await db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

async function purgeExpiredSessions(db) {
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
}

module.exports = {
  SESSION_COOKIE,
  LANG_COOKIE,
  SESSION_TTL_MS,
  hashPassword,
  verifyPassword,
  newSessionId,
  newCsrf,
  sha256,
  createSession,
  getSession,
  destroySession,
  purgeExpiredSessions
};
