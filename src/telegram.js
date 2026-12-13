'use strict';

/**
 * Telegram helpers. Used for admin alerts and (optionally) for the
 * admin bot menu. All calls fail soft: the site must keep working
 * even if Telegram is unreachable.
 */

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

function isConfigured() {
  return Boolean(TOKEN && CHAT_ID);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Telegram calls occasionally fail on flaky networks (timeouts, 502s).
 * Retry a few times so automatic backups are not lost on a single blip.
 */
async function fetchWithRetry(url, init = {}, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        if (attempt < attempts - 1) {
          await sleep(Math.max(1000, retryAfter * 1000) * (attempt + 1));
          continue;
        }
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < attempts - 1) await sleep(1000 * (attempt + 1));
    }
  }
  throw lastError || new Error('Telegram network error');
}

async function api(method, payload) {
  if (!TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  const res = await fetchWithRetry(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  }
  return data.result;
}

async function sendMessage(text, options = {}) {
  if (!isConfigured() && !options.force) {
    console.log(`[telegram:disabled] ${String(text).replace(/\n/g, ' | ')}`);
    return { ok: false, reason: 'not-configured' };
  }
  const payload = {
    chat_id: options.chatId || CHAT_ID,
    text,
    parse_mode: options.parseMode || 'HTML',
    disable_web_page_preview: true,
    ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {})
  };
  return api('sendMessage', payload);
}

async function sendDocument(buffer, filename, caption = '', options = {}) {
  if (!isConfigured() && !options.force) {
    console.log(`[telegram:disabled] document ${filename} ${caption}`);
    return { ok: false, reason: 'not-configured' };
  }
  if (!TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  const form = new FormData();
  form.append('chat_id', String(options.chatId || CHAT_ID));
  form.append('document', new Blob([buffer], { type: options.mime || 'application/json' }), filename);
  if (caption) form.append('caption', caption.slice(0, 1024));
  const res = await fetchWithRetry(`https://api.telegram.org/bot${TOKEN}/sendDocument`, {
    method: 'POST',
    body: form
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    throw new Error(`Telegram sendDocument failed: ${data.description || res.status}`);
  }
  return data.result;
}

/**
 * Notify the operator. Never throws.
 */
async function notify(text) {
  if (!isConfigured()) {
    console.log(`[telegram:disabled] ${text.replace(/\n/g, ' | ')}`);
    return { ok: false, reason: 'not-configured' };
  }
  try {
    await sendMessage(text);
    return { ok: true };
  } catch (err) {
    console.error('[telegram] notify failed:', err.message);
    return { ok: false, reason: err.message };
  }
}

async function getFilePath(fileId) {
  const result = await api('getFile', { file_id: fileId });
  return result.file_path;
}

async function downloadFile(filePath) {
  const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${filePath}`);
  if (!res.ok) throw new Error(`Telegram file download failed: ${res.status}`);
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

async function setWebhook(baseUrl) {
  if (!isConfigured()) return { ok: false, reason: 'not-configured' };
  const url = String(baseUrl || process.env.BASE_URL || '').replace(/\/+$/,'') + '/telegram/webhook';
  try {
    await api('setWebhook', { url, allowed_updates: ['message','callback_query'] });
    return { ok: true, url };
  } catch (err) { return { ok: false, reason: err.message }; }
}

async function registerCommands() {
  if (!isConfigured()) return { ok: false, reason: 'not-configured' };
  try {
    await api('setMyCommands', { commands: [
      {command:'menu', description:'Show menu buttons'},
      {command:'status', description:'Show counts'},
      {command:'pending', description:'Pending signups'},
      {command:'approved', description:'Approved signups'},
      {command:'waiting', description:'Waiting signups'},
      {command:'delivered', description:'Delivered signups'},
      {command:'open', description:'Open signups'},
      {command:'close', description:'Close signups'},
      {command:'approve', description:'Approve signup (SU-XXXXXX)'},
      {command:'deny', description:'Deny signup (SU-XXXXXX)'},
      {command:'deliver', description:'Mark delivered (SU-XXXXXX)'},
      {command:'temppass', description:'Generate temp password (SU-XXXXXX)'},
      {command:'setpass', description:'Set password (SU-XXXXXX newpass)'},
      {command:'backup', description:'Send backup JSON file now'},
      {command:'backupzip', description:'Send uploaded files ZIP now'},
      {command:'restore', description:'Restore the latest backup now'},
      {command:'claims', description:'Latest claims'},
      {command:'claim', description:'One claim (LL-XXXXXX)'},
      {command:'gift', description:'Attach gift to claim'}
    ]});
    return { ok: true };
  } catch (err) { return { ok: false, reason: err.message }; }
}

module.exports = {
  isConfigured,
  sendMessage,
  sendDocument,
  notify,
  registerCommands,
  setWebhook,
  getFilePath,
  downloadFile,
  escapeHtml,
  api
};
