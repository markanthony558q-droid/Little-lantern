'use strict';

/**
 * Telegram admin bot: notification target plus a deliberately narrow
 * command surface. Details are masked here; full records live behind
 * the admin dashboard, which has sessions and an audit log.
 */

const path = require('node:path');
const fs = require('node:fs');

const { db, GIFT_DIR, now, addEvent, audit } = require('./db');
const telegram = require('./telegram');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf']);

function allowedChat(chatId) {
  const expected = process.env.TELEGRAM_CHAT_ID;
  if (!expected) return false;
  return String(chatId) === String(expected);
}

function maskPhone(phone) {
  if (!phone) return '—';
  const s = String(phone);
  if (s.length <= 4) return '•'.repeat(s.length);
  return `${s.slice(0, 3)}${'•'.repeat(Math.max(0, s.length - 6))}${s.slice(-3)}`;
}

function maskName(name) {
  if (!name) return '—';
  const parts = String(name).trim().split(/\s+/);
  return parts
    .map((p) => (p.length <= 2 ? p : `${p[0]}${'•'.repeat(Math.max(1, p.length - 2))}${p.slice(-1)}`))
    .join(' ');
}

function findClaim(ref) {
  if (!ref) return null;
  return db.prepare('SELECT * FROM claims WHERE UPPER(ref) = UPPER(?)').get(String(ref).trim());
}

/* ------------------------------ commands ---------------------------- */

async function cmdStatus(chatId) {
  const rows = db.prepare('SELECT status, COUNT(*) AS c FROM claims GROUP BY status').all();
  const map = Object.fromEntries(rows.map((r) => [r.status, r.c]));
  const total = rows.reduce((sum, r) => sum + r.c, 0);
  const messages = db.prepare('SELECT COUNT(*) AS c FROM support_messages').get().c;

  await telegram.sendMessage(
    [
      '<b>Little Lantern</b>',
      `Claims: ${total}`,
      `Reserved: ${map.reserved || 0}`,
      `Confirmed: ${map.claimed || 0}`,
      `Card ready: ${map.card_ready || 0}`,
      `Delivered: ${map.delivered || 0}`,
      `Support messages: ${messages}`,
      '',
      `Dashboard: ${BASE_URL}/admin`
    ].join('\n'),
    { chatId }
  );
}

async function cmdClaims(chatId) {
  const rows = db
    .prepare('SELECT ref, family_name, phone, city, status FROM claims ORDER BY id DESC LIMIT 10')
    .all();

  if (!rows.length) {
    return telegram.sendMessage('No claims yet.', { chatId });
  }

  const lines = rows.map(
    (r) => `• <b>${telegram.escapeHtml(r.ref)}</b> ${telegram.escapeHtml(maskName(r.family_name))} · ${telegram.escapeHtml(
      maskPhone(r.phone)
    )} · ${telegram.escapeHtml(r.city || '—')} · <i>${telegram.escapeHtml(r.status)}</i>`
  );

  await telegram.sendMessage(
    ['<b>Latest claims</b> (masked)', ...lines, '', 'Use /claim REF for one record.'].join('\n'),
    { chatId }
  );
}

async function cmdClaim(chatId, ref) {
  const claim = findClaim(ref);
  if (!claim) return telegram.sendMessage(`No claim found for <code>${telegram.escapeHtml(ref || '—')}</code>.`, { chatId });

  const keyboard = {
    inline_keyboard: [[{ text: 'Open in dashboard', url: `${BASE_URL}/admin/claims/${claim.id}` }]]
  };

  await telegram.sendMessage(
    [
      `<b>${telegram.escapeHtml(claim.ref)}</b> · <i>${telegram.escapeHtml(claim.status)}</i>`,
      `Name: ${telegram.escapeHtml(maskName(claim.family_name))}`,
      `Phone: ${telegram.escapeHtml(maskPhone(claim.phone))}`,
      `City: ${telegram.escapeHtml(claim.city || '—')}`,
      `Lang: ${telegram.escapeHtml(claim.locale)}`,
      '',
      'Full details are in the dashboard (signed in, audited).'
    ].join('\n'),
    { chatId, replyMarkup: keyboard }
  );
}

async function cmdGift(chatId, message, ref) {
  const claim = findClaim(ref);
  if (!claim) return telegram.sendMessage(`No claim found for <code>${telegram.escapeHtml(ref || '—')}</code>.`, { chatId });

  let fileId = null;
  let originalName = 'card';

  if (Array.isArray(message.photo) && message.photo.length) {
    fileId = message.photo[message.photo.length - 1].file_id;
    originalName = 'card.jpg';
  } else if (message.document) {
    fileId = message.document.file_id;
    originalName = message.document.file_name || 'card';
  }

  if (!fileId) {
    return telegram.sendMessage(
      'Send a photo with the caption <code>/gift LL-XXXXXX</code>, or a document the same way.',
      { chatId }
    );
  }

  const ext = path.extname(originalName).toLowerCase() || '.jpg';
  if (!ALLOWED_EXT.has(ext)) {
    return telegram.sendMessage('That file type is not allowed. Send an image or a PDF.', { chatId });
  }

  const remotePath = await telegram.getFilePath(fileId);
  const buffer = await telegram.downloadFile(remotePath);

  const safeName = `${claim.ref.replace(/[^A-Za-z0-9-]/g, '')}-${Date.now()}${ext}`;
  fs.writeFileSync(path.join(GIFT_DIR, safeName), buffer);

  db.prepare(`UPDATE claims SET gift_path = ?, status = 'card_ready', updated_at = ? WHERE id = ?`).run(
    safeName,
    now(),
    claim.id
  );
  addEvent(claim.id, 'card_ready', null);
  audit({ action: 'claim.gift.telegram', entity: 'claim', entityId: claim.ref, detail: safeName });

  await telegram.sendMessage(
    `✅ Card attached to <b>${telegram.escapeHtml(claim.ref)}</b> and published to the family's page.`,
    { chatId }
  );
}

/* ------------------------------ entry point ------------------------- */

async function handleUpdate(update) {
  try {
    const message = update.message;

    if (message) {
      const chatId = message.chat && message.chat.id;
      if (!allowedChat(chatId)) {
        console.warn('[telegram] ignored message from unauthorised chat', chatId);
        return { ok: false, reason: 'unauthorised-chat' };
      }

      const text = String(message.text || '').trim();
      const [command, ...rest] = text.split(/\s+/);
      const arg = rest.join(' ').trim();

      if (command === '/start' || command === '/help') {
        await telegram.sendMessage(
          [
            '<b>Little Lantern admin bot</b>',
            '',
            '/status — counts',
            '/claims — latest claims (masked)',
            '/claim LL-XXXXXX — one claim, masked',
            '/gift LL-XXXXXX — attach a photo as the card for that family',
            '',
            'Full details: ' + BASE_URL + '/admin'
          ].join('\n'),
          { chatId }
        );
        return { ok: true };
      }

      if (command === '/status') return await cmdStatus(chatId).then(() => ({ ok: true }));
      if (command === '/claims') return await cmdClaims(chatId).then(() => ({ ok: true }));
      if (command === '/claim') return await cmdClaim(chatId, arg).then(() => ({ ok: true }));
      if (command === '/gift') return await cmdGift(chatId, message, arg).then(() => ({ ok: true }));

      return { ok: true, ignored: true };
    }

    if (update.callback_query) {
      const chatId = update.callback_query.message && update.callback_query.message.chat.id;
      if (!allowedChat(chatId)) return { ok: false, reason: 'unauthorised-chat' };
      await telegram.api('answerCallbackQuery', { callback_query_id: update.callback_query.id });
      return { ok: true };
    }

    return { ok: true, ignored: true };
  } catch (err) {
    console.error('[telegram] update failed:', err.message);
    return { ok: false, reason: err.message };
  }
}

module.exports = { handleUpdate, allowedChat, findClaim, maskPhone, maskName };
