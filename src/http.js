'use strict';

/**
 * Minimal HTTP helpers — no dependencies.
 */

const fs = require('node:fs');
const path = require('node:path');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: https://api.qrserver.com; style-src 'self'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
};

function applySecurityHeaders(res, isHttps) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (isHttps) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
}

function sendHtml(res, status, body, extraHeaders = {}) {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(buf);
}

function sendText(res, status, body, extraHeaders = {}) {
  const buf = Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    ...extraHeaders
  });
  res.end(buf);
}

function sendJson(res, status, data, extraHeaders = {}) {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    ...extraHeaders
  });
  res.end(buf);
}

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon'
};

function sendFile(res, filePath, { downloadName = null, cache = 'public, max-age=3600' } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');

  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache
  };
  if (downloadName) {
    headers['Content-Disposition'] = `inline; filename="${String(downloadName).replace(/["\\\r\n]/g, '')}"`;
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end();
}

/* ---------------------------- cookies ------------------------------ */

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

function cookie(name, value, { maxAge = null, path: p = '/', httpOnly = true, secure = false, sameSite = 'Lax' } = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`, `Path=${p}`, `SameSite=${sameSite}`];
  if (httpOnly) bits.push('HttpOnly');
  if (secure) bits.push('Secure');
  if (maxAge !== null) bits.push(`Max-Age=${maxAge}`);
  return bits.join('; ');
}

/* ---------------------------- bodies ------------------------------- */

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseForm(buffer) {
  const out = {};
  const text = buffer.toString('utf8');
  for (const pair of text.split('&')) {
    if (!pair) continue;
    const idx = pair.indexOf('=');
    const rawKey = idx === -1 ? pair : pair.slice(0, idx);
    const rawVal = idx === -1 ? '' : pair.slice(idx + 1);
    const key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    const val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    if (out[key] === undefined) out[key] = val;
  }
  return out;
}

function parseMultipart(buffer, boundary) {
  const fields = {};
  const files = [];
  if (!boundary) return { fields, files };

  // latin1 keeps a 1:1 byte mapping, so splitting binary data is safe.
  const parts = buffer.toString('latin1').split(`--${boundary}`);

  for (const part of parts) {
    if (!part || part.startsWith('--')) continue;

    let chunk = part;
    if (chunk.startsWith('\r\n')) chunk = chunk.slice(2);
    if (chunk.endsWith('\r\n')) chunk = chunk.slice(0, -2);
    if (!chunk) continue;

    const sep = chunk.indexOf('\r\n\r\n');
    if (sep === -1) continue;

    const head = chunk.slice(0, sep);
    const data = Buffer.from(chunk.slice(sep + 4), 'latin1');

    const nameMatch = /name="([^"]*)"/i.exec(head);
    const fileMatch = /filename="([^"]*)"/i.exec(head);
    const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(head);

    if (!nameMatch) continue;
    const name = nameMatch[1];

    if (fileMatch && fileMatch[1]) {
      files.push({
        field: name,
        filename: fileMatch[1],
        contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
        data
      });
    } else {
      fields[name] = data.toString('utf8');
    }
  }

  return { fields, files };
}

module.exports = {
  applySecurityHeaders,
  sendHtml,
  sendText,
  sendJson,
  sendFile,
  redirect,
  parseCookies,
  cookie,
  readBody,
  parseForm,
  parseMultipart
};
