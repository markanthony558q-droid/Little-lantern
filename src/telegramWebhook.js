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
const auth = require('./auth');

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
      '<b>Little Lantern Gifting Cargo</b>',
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

      const text = String(message.text || message.caption || '').trim();
      const [command, ...rest] = text.split(/\s+/);
      const arg = rest.join(' ').trim();

      // Auto-restore: forward a backup JSON (or the uploaded files ZIP) to the bot.
      if (message.document && !String(command || '').toLowerCase().startsWith('/gift')) {
        const fname = String(message.document.file_name || '').toLowerCase();
        const isJson = fname.endsWith('.json');
        const isZip = fname.endsWith('.zip');
        if (isJson || isZip) {
          try {
            const backup = require('./backup');
            const remotePath = await telegram.getFilePath(message.document.file_id);
            const buffer = await telegram.downloadFile(remotePath);
            let text;
            if (isZip) {
              const files = backup.restoreUploadsZip(buffer);
              audit({ action: 'restore.telegram', entity: 'uploads', detail: 'files=' + files, ip: 'telegram' });
              text = files
                ? '\u2705 Uploaded files restored from Telegram ZIP (<b>' + files + '</b> files).'
                : '\u26a0\ufe0f That ZIP did not contain any upload files (png/jpg/gif/webp/svg/pdf).';
            } else {
              const data = JSON.parse(buffer.toString('utf8'));
              const restored = backup.restoreFromJson(data);
              backup.writeSnapshot();
              audit({ action: 'restore.telegram', entity: 'backup', detail: 'rows=' + restored, ip: 'telegram' });
              text = '\u2705 Backup restored from Telegram file (<b>' + restored + '</b> rows). Check Admin \u2192 Signups / Marketers.';
            }
            await telegram.sendMessage(text, { chatId });
            return { ok: true };
          } catch (err) {
            await telegram.sendMessage('\u26a0\ufe0f Could not restore that file: ' + telegram.escapeHtml(err.message || 'unknown error'), { chatId });
            return { ok: false, reason: err.message };
          }
        }
      }

      if (command === '/start' || command === '/help' || command === '/menu') {
        const openRow = db.prepare("SELECT value FROM settings WHERE key='signups_open'").get();
        const open = !openRow || openRow.value !== '0';
        await telegram.sendMessage(
          '<b>Little Lantern Gifting Cargo admin bot</b>\n\nSignups: ' + (open ? '✅ OPEN' : '⛔ CLOSED') + '\n\nTap an action, or use commands:\n/menu /open /close /pending /approved /waiting /delivered\n/approve SU-XXXXXX /deny SU-XXXXXX /deliver SU-XXXXXX\n/temppass SU-XXXXXX (generate temp password)\n/setpass SU-XXXXXX newpassword (set password)\n/backup (send backup JSON file)\n/backupzip (send uploaded files ZIP)\n/restore (restore latest backup)',
          {
            chatId,
            replyMarkup: {
              inline_keyboard: [
                [{ text: '✅ Open signups', callback_data: 'signup:open' }, { text: '⛔ Close signups', callback_data: 'signup:close' }],
                [{ text: '📋 Pending', callback_data: 'signup:list' }, { text: '✅ Approved', callback_data: 'signup:approved' }],
                [{ text: '⏳ Waiting', callback_data: 'signup:waiting' }, { text: '📦 Delivered', callback_data: 'signup:delivered' }],
                [{ text: '📊 Status', callback_data: 'admin:status' }, { text: '🎁 Claims', callback_data: 'admin:claims' }],
                [{ text: '💾 Backup now', callback_data: 'admin:backup' }, { text: '🔐 Temp password help', callback_data: 'admin:temppass' }],
                [{ text: '\u267B\uFE0F Restore backup', callback_data: 'admin:restore' }, { text: '\u{1F5BC} Files ZIP', callback_data: 'admin:backupzip' }],
                [{ text: '✖ Cancel / Minimise', callback_data: 'admin:cancel' }]
              ]
            }
          }
        );
        return { ok: true };
      }

      if (command === '/open') {
        db.prepare("INSERT INTO settings(key,value,updated_at) VALUES ('signups_open','1',?) ON CONFLICT(key) DO UPDATE SET value='1', updated_at=excluded.updated_at").run(now());
        await telegram.sendMessage('? Signups are now OPEN.', { chatId });
        return { ok: true };
      }
      if (command === '/close') {
        db.prepare("INSERT INTO settings(key,value,updated_at) VALUES ('signups_open','0',?) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=excluded.updated_at").run(now());
        await telegram.sendMessage('? Signups are now CLOSED. New people cannot sign up.', { chatId });
        return { ok: true };
      }
      if (command === '/pending' || command === '/approved' || command === '/waiting' || command === '/delivered') {
        const statusFilter = command === '/approved' ? "status='approved'" : command === '/waiting' ? "status='waiting'" : command === '/delivered' ? "status='delivered'" : "status IN ('pending','waiting')";
        const label = command === '/approved' ? 'Approved signups' : command === '/waiting' ? 'Waiting signups' : command === '/delivered' ? 'Delivered signups' : 'Pending signups';
        const rows = db.prepare("SELECT ref,name,phone,city,country,status FROM signups WHERE " + statusFilter + " ORDER BY id DESC LIMIT 15").all();
        if (!rows.length) { await telegram.sendMessage('No ' + label.toLowerCase() + '.', { chatId }); return { ok: true }; }
        const lines = rows.map(r => '- <b>' + telegram.escapeHtml(r.ref) + '</b> ' + telegram.escapeHtml(maskName(r.name)) + ' - ' + telegram.escapeHtml(maskPhone(r.phone)) + ' - ' + telegram.escapeHtml(r.country||'-') + '/' + telegram.escapeHtml(r.city||'-') + ' - ' + telegram.escapeHtml(r.status));
        await telegram.sendMessage(['<b>' + label + '</b>', ...lines, '', 'Commands: /approve SU-XXXXXX /deny SU-XXXXXX /deliver SU-XXXXXX'].join('\n'), { chatId });
        return { ok: true };
      }
      if (command === '/deliver') {
        const ref = String(arg||'').trim().toUpperCase();
        const row = db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
        if (!row) { await telegram.sendMessage('Signup not found: ' + telegram.escapeHtml(ref), { chatId }); return { ok: true }; }
        db.prepare("UPDATE signups SET status='delivered', updated_at=? WHERE id=?").run(now(), row.id);
        await telegram.sendMessage('Delivered: <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')', { chatId });
        return { ok: true };
      }
      if (command === '/approve') {
        const ref = String(arg||'').trim().toUpperCase();
        const row = db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
        if (!row) { await telegram.sendMessage('Signup not found: ' + telegram.escapeHtml(ref), { chatId }); return { ok: true }; }
        const code = row.verify_code || String(Math.floor(100000 + Math.random()*900000));
        db.prepare("UPDATE signups SET status='approved', verify_code=?, updated_at=? WHERE id=?").run(code, now(), row.id);
        await telegram.sendMessage('✅ Approved <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')\nVerification code: <code>' + telegram.escapeHtml(code) + '</code>\nShare this code with the person.', { chatId });
        return { ok: true };
      }
      if (command === '/deny') {
        const ref = String(arg||'').trim().toUpperCase();
        const row = db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
        if (!row) { await telegram.sendMessage('Signup not found: ' + telegram.escapeHtml(ref), { chatId }); return { ok: true }; }
        db.prepare("UPDATE signups SET status='denied', updated_at=? WHERE id=?").run(now(), row.id);
        await telegram.sendMessage('❌ Denied <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ').', { chatId });
        return { ok: true };
      }

      if (command === '/temppass') {
        const ref = String(arg||'').trim().toUpperCase();
        if (!ref) { await telegram.sendMessage('Use: <code>/temppass SU-XXXXXX</code>', { chatId }); return { ok: true }; }
        const row = db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
        if (!row) { await telegram.sendMessage('Signup not found: ' + telegram.escapeHtml(ref), { chatId }); return { ok: true }; }
        const temp = 'LL' + Math.random().toString(36).slice(2,8).toUpperCase() + '!';
        const pw = auth.hashPassword(temp);
        db.prepare('UPDATE signups SET password_salt=?, password_hash=?, session_version=COALESCE(session_version,0)+1, updated_at=? WHERE id=?').run(pw.salt, pw.hash, now(), row.id);
        audit({ action: 'signup.password_reset_generated_telegram', entity: 'signup', entityId: row.id, detail: row.ref, ip: 'telegram' });
        await telegram.sendMessage('🔐 Temporary password set for <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')\n\nTemporary password (share privately): <code>' + telegram.escapeHtml(temp) + '</code>\n\nThe member was logged out. <b>Tell them to contact WhatsApp or LINE support to receive this temporary password</b>, then log in and change it in their dashboard.', { chatId });
        return { ok: true };
      }

      if (command === '/setpass') {
        const raw = String(arg||'').trim();
        const m = raw.match(/^(\S+)\s+(.+)$/);
        const ref = m ? m[1].toUpperCase() : raw.toUpperCase();
        const newPass = m ? m[2].trim() : '';
        if (!ref || !newPass) { await telegram.sendMessage('Use: <code>/setpass SU-XXXXXX NewPassword123</code>', { chatId }); return { ok: true }; }
        if (newPass.length < 6) { await telegram.sendMessage('Password must be at least 6 characters.', { chatId }); return { ok: true }; }
        const row = db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
        if (!row) { await telegram.sendMessage('Signup not found: ' + telegram.escapeHtml(ref), { chatId }); return { ok: true }; }
        const pw = auth.hashPassword(newPass);
        db.prepare('UPDATE signups SET password_salt=?, password_hash=?, session_version=COALESCE(session_version,0)+1, updated_at=? WHERE id=?').run(pw.salt, pw.hash, now(), row.id);
        audit({ action: 'signup.password_set_by_admin_telegram', entity: 'signup', entityId: row.id, detail: row.ref, ip: 'telegram' });
        await telegram.sendMessage('🔐 Password updated for <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')\n\nThe member was logged out. <b>Tell them to contact WhatsApp or LINE support to receive the new password</b>, then log in and change it in their dashboard.', { chatId });
        return { ok: true };
      }

      if (command === '/backup') {
        const backup = require('./backup');
        backup.writeSnapshot();
        const buf = backup.backupBuffer();
        const stamp = new Date().toISOString().slice(0,19).replace(/[:T]/g,'-');
        await telegram.sendDocument(buf, `little-lantern-backup-${stamp}.json`, 'Little Lantern backup. Restore in Admin \u2192 Settings, or forward this file back to the bot.', { chatId, mime: 'application/json' });
        return { ok: true };
      }

      if (command === '/backupzip') {
        const backup = require('./backup');
        const result = backup.sendTelegramUploads('On request');
        if (!result.ok && result.reason === 'no-files') {
          await telegram.sendMessage('No uploaded files yet, so there is no files ZIP to send.', { chatId });
        }
        return { ok: true };
      }

      if (command === '/restore') {
        const backup = require('./backup');
        try {
          let restored = backup.restoreLocalSnapshot();
          if (!restored) {
            try { restored = await backup.restoreFromGitHub(); } catch (err) { console.error('[restore] GitHub fallback failed:', err.message); }
          }
          if (!restored) {
            await telegram.sendMessage('No backup is stored on this server (Render free storage may have wiped it).\n\n<b>Forward the latest little-lantern-backup-....json file to this chat</b> and I will restore it automatically.\n\nYou can also send the little-lantern-files-....zip to restore uploaded images.', { chatId });
            return { ok: true, restored: 0 };
          }
          await telegram.sendMessage('\u267B\uFE0F Restored <b>' + restored + '</b> rows from the last backup stored on this server.', { chatId });
          return { ok: true, restored };
        } catch (err) {
          await telegram.sendMessage('\u26A0\uFE0F Restore failed: ' + telegram.escapeHtml(err.message || 'unknown error'), { chatId });
          return { ok: false, reason: err.message };
        }
      }

      if (command === '/status') return await cmdStatus(chatId).then(() => ({ ok: true }));
      if (command === '/claims') return await cmdClaims(chatId).then(() => ({ ok: true }));
      if (command === '/claim') return await cmdClaim(chatId, arg).then(() => ({ ok: true }));
      if (command === '/gift') return await cmdGift(chatId, message, arg).then(() => ({ ok: true }));

      return { ok: true, ignored: true };
    }

    if (update.callback_query) {
      const q = update.callback_query;
      const chatId = q.message && q.message.chat && q.message.chat.id;
      const msgId = q.message && q.message.message_id;
      if (!allowedChat(chatId)) return { ok: false, reason: 'unauthorised-chat' };
      const data = String(q.data || '');
      const parts = data.split(':');
      const minimize = async (text) => {
        try { await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: text || 'Done' }); } catch {}
        if (chatId && msgId) {
          try { await telegram.api('editMessageText', { chat_id: chatId, message_id: msgId, text: text || 'Closed.', reply_markup: { inline_keyboard: [] } }); } catch {}
        }
      };
      if (parts[0] === 'admin') {
        const action = parts[1];
        if (action === 'cancel') { await minimize('Closed.'); return { ok: true }; }
        if (action === 'status') { await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Sending status' }); await cmdStatus(chatId); return { ok: true }; }
        if (action === 'claims') { await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Sending claims' }); await cmdClaims(chatId); return { ok: true }; }
        if (action === 'temppass') {
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Password help' });
          await telegram.sendMessage('<b>Member password reset</b>\n\nGenerate a random temporary password:\n<code>/temppass SU-XXXXXX</code>\n\nSet a specific password:\n<code>/setpass SU-XXXXXX NewPassword123</code>\n\nThe member will be logged out and must log in with the new password. After login they can change it in their dashboard.', { chatId });
          return { ok: true };
        }
        if (action === 'backup') {
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Sending backup' });
          const backup = require('./backup');
          backup.writeSnapshot();
          const buf = backup.backupBuffer();
          const stamp = new Date().toISOString().slice(0,19).replace(/[:T]/g,'-');
          await telegram.sendDocument(buf, `little-lantern-backup-${stamp}.json`, 'Little Lantern backup. Restore in Admin \u2192 Settings, or forward this file back to the bot.', { chatId, mime: 'application/json' });
          return { ok: true };
        }
        if (action === 'backupzip') {
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Sending files ZIP' });
          const backup = require('./backup');
          const result = backup.sendTelegramUploads('On request');
          if (!result.ok && result.reason === 'no-files') {
            await telegram.sendMessage('No uploaded files yet, so there is no files ZIP to send.', { chatId });
          }
          return { ok: true };
        }
        if (action === 'restore') {
          const backup = require('./backup');
          let restored = 0;
          try { restored = backup.restoreLocalSnapshot(); } catch (err) {
            await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Restore failed', show_alert: true });
            await telegram.sendMessage('\u26A0\uFE0F Restore failed: ' + telegram.escapeHtml(err.message || 'unknown error'), { chatId });
            return { ok: false, reason: err.message };
          }
          if (!restored) {
            try { restored = await backup.restoreFromGitHub(); } catch (err) { console.error('[restore] GitHub fallback failed:', err.message); }
          }
          if (!restored) {
            await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'No backup on server' });
            await telegram.sendMessage('No backup is stored on this server (Render free storage may have wiped it).\n\n<b>Forward the latest little-lantern-backup-....json file to this chat</b> and I will restore it automatically.\n\nYou can also send the little-lantern-files-....zip to restore uploaded images.', { chatId });
            return { ok: true, restored: 0 };
          }
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Restored ' + restored + ' rows' });
          await telegram.sendMessage('\u267B\uFE0F Restored <b>' + restored + '</b> rows from the last backup stored on this server.', { chatId });
          return { ok: true, restored };
        }
      }
      if (parts[0] === 'signup') {
        const action = parts[1];
        const ref = String(parts[2] || '').trim().toUpperCase();
        if (action === 'cancel') { await minimize('Closed.'); return { ok: true }; }
        if (action === 'open') {
          db.prepare("INSERT INTO settings(key,value,updated_at) VALUES ('signups_open','1',?) ON CONFLICT(key) DO UPDATE SET value='1', updated_at=excluded.updated_at").run(now());
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Signups OPEN' });
          await minimize('✅ Signups are now OPEN.');
          return { ok: true };
        }
        if (action === 'close') {
          db.prepare("INSERT INTO settings(key,value,updated_at) VALUES ('signups_open','0',?) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=excluded.updated_at").run(now());
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Signups CLOSED' });
          await minimize('⛔ Signups are now CLOSED.');
          return { ok: true };
        }
        if (action === 'list' || action === 'approved' || action === 'waiting' || action === 'delivered') {
          const statusFilter = action === 'approved' ? "status='approved'" : action === 'waiting' ? "status='waiting'" : action === 'delivered' ? "status='delivered'" : "status IN ('pending','waiting')";
          const label = action === 'approved' ? 'Approved signups' : action === 'waiting' ? 'Waiting signups' : action === 'delivered' ? 'Delivered signups' : 'Pending signups';
          const rows = db.prepare("SELECT ref,name,phone,city,country,status FROM signups WHERE " + statusFilter + " ORDER BY id DESC LIMIT 15").all();
          const text = rows.length ? ('<b>' + label + '</b>\n' + rows.map(r => '? <b>' + telegram.escapeHtml(r.ref) + '</b> ' + telegram.escapeHtml(maskName(r.name)) + ' ? ' + telegram.escapeHtml(maskPhone(r.phone)) + ' ? ' + telegram.escapeHtml(r.status)).join('\n')) : ('No ' + label.toLowerCase() + '.');
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: rows.length ? (label + ' sent') : ('No ' + label.toLowerCase()) });
          await telegram.sendMessage(text, { chatId });
          return { ok: true };
        }
        if (action === 'deliver') {
          const row = db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
          if (!row) { await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Signup not found', show_alert: true }); return { ok: true }; }
          db.prepare("UPDATE signups SET status='delivered', updated_at=? WHERE id=?").run(now(), row.id);
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Marked delivered' });
          await minimize('📦 Delivered ' + row.ref);
          await telegram.sendMessage('📦 Marked as delivered: <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')', { chatId });
          return { ok: true };
        }
        const row = db.prepare('SELECT * FROM signups WHERE UPPER(ref)=UPPER(?)').get(ref);
        if (!row) {
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Signup not found', show_alert: true });
          return { ok: true };
        }
        if (action === 'approve') {
          const code = row.verify_code || String(Math.floor(100000 + Math.random()*900000));
          db.prepare("UPDATE signups SET status='approved', verify_code=?, updated_at=? WHERE id=?").run(code, now(), row.id);
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Approved' });
          await minimize('✅ Approved ' + row.ref);
          await telegram.sendMessage('✅ Approved <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')\nVerification code: <code>' + telegram.escapeHtml(code) + '</code>\nShare this code with the person.', { chatId });
          return { ok: true };
        }
        if (action === 'relogin') {
          db.prepare("UPDATE signups SET session_version = COALESCE(session_version,0) + 1, updated_at=? WHERE id=?").run(now(), row.id);
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Re-login requested' });
          await minimize('🔐 Re-login requested for ' + row.ref);
          await telegram.sendMessage('🔐 Asked to re-login: <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')\nThey have been logged out and must sign in again with email and password.', { chatId });
          return { ok: true };
        }
        if (action === 'wait') {
          db.prepare("UPDATE signups SET status='waiting', updated_at=? WHERE id=?").run(now(), row.id);
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Marked as waiting' });
          await minimize('⏳ Waiting ' + row.ref);
          await telegram.sendMessage('⏳ Marked as waiting: <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')', { chatId });
          return { ok: true };
        }
        if (action === 'deny') {
          db.prepare("UPDATE signups SET status='denied', updated_at=? WHERE id=?").run(now(), row.id);
          await telegram.api('answerCallbackQuery', { callback_query_id: q.id, text: 'Denied' });
          await minimize('❌ Denied ' + row.ref);
          await telegram.sendMessage('❌ Denied <b>' + telegram.escapeHtml(row.ref) + '</b> (' + telegram.escapeHtml(maskName(row.name)) + ')', { chatId });
          return { ok: true };
        }
      }
      await telegram.api('answerCallbackQuery', { callback_query_id: q.id });
      return { ok: true };
    }

    return { ok: true, ignored: true };
  } catch (err) {
    console.error('[telegram] update failed:', err.message);
    return { ok: false, reason: err.message };
  }
}

module.exports = { handleUpdate, allowedChat, findClaim, maskPhone, maskName };
