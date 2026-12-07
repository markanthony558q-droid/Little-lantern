'use strict';

/**
 * WhatsApp, at zero cost and without pretending otherwise.
 *
 * Two modes:
 *
 *   1. MANUAL (default, no signup, no card)
 *      We cannot read your WhatsApp inbox without an API, so the site does
 *      the honest half: it builds a wa.me deep link with the reply already
 *      typed. One tap opens your WhatsApp Business app and sends it.
 *      The reply is still recorded against the conversation here.
 *
 *   2. CLOUD API (optional, free tier)
 *      If you register a Meta app and set WHATSAPP_CLOUD_TOKEN +
 *      WHATSAPP_PHONE_NUMBER_ID, replies are sent by the server, and
 *      inbound customer messages arrive at /webhooks/whatsapp and show up
 *      in the admin inbox like any other support message.
 *
 * Nothing here costs money. Nothing here bypasses WhatsApp's terms.
 */

const GRAPH = 'https://graph.facebook.com/v21.0';

function digits(raw) {
  const s = String(raw || '').replace(/[^\d+]/g, '');
  if (!s) return '';
  // 0044... -> 44...
  if (s.startsWith('00')) return s.slice(2).replace(/\D/g, '');
  return s.replace(/\D/g, '');
}

function cloudConfig() {
  const token = process.env.WHATSAPP_CLOUD_TOKEN || '';
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
  return { token, phoneId, ready: Boolean(token && phoneId) };
}

function isCloudReady() {
  return cloudConfig().ready;
}

/** Your public chat link, from SUPPORT_WHATSAPP. Works with the phone app. */
function chatLink(phone = process.env.SUPPORT_WHATSAPP, text = '') {
  const number = digits(phone);
  if (!number) return null;
  const base = `https://wa.me/${number}`;
  return text ? `${base}?text=${encodeURIComponent(text)}` : base;
}

/** Send a plain text message through the Cloud API (only if configured). */
async function sendText(to, body) {
  const { token, phoneId, ready } = cloudConfig();
  if (!ready) return { ok: false, reason: 'not-configured' };

  const target = digits(to);
  if (!target) return { ok: false, reason: 'no-number' };

  try {
    const res = await fetch(`${GRAPH}/${phoneId}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: target,
        type: 'text',
        text: { preview_url: false, body: String(body).slice(0, 4096) }
      }),
      signal: AbortSignal.timeout(15000)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, reason: data?.error?.message || `HTTP ${res.status}` };
    return { ok: true, id: data?.messages?.[0]?.id || null };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/* ------------------------------------------------------------------ *
 * Webhook (Cloud API only)
 * ------------------------------------------------------------------ */

function verifyWebhook(query) {
  const expected = process.env.WHATSAPP_VERIFY_TOKEN || '';
  return (
    Boolean(expected) &&
    query['hub.mode'] === 'subscribe' &&
    query['hub.verify_token'] === expected
  );
}

/**
 * Turn a Cloud API payload into the small shape the inbox understands.
 * Returns [] for anything that is not an inbound text message.
 */
function parseWebhook(payload) {
  const out = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];

  for (const entry of entries) {
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change.value || {};
      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      const messages = Array.isArray(value.messages) ? value.messages : [];

      for (const m of messages) {
        const contact = contacts.find((c) => c.wa_id === m.from) || {};
        const text =
          m.text?.body ||
          m.button?.text ||
          m.interactive?.button_reply?.title ||
          m.interactive?.list_reply?.title ||
          (m.type === 'image' ? '[photo]' : '') ||
          (m.type === 'document' ? '[document]' : '') ||
          (m.type === 'audio' ? '[voice note]' : '') ||
          '';

        if (!text) continue;

        out.push({
          from: digits(m.from),
          name: contact.profile?.name || null,
          text: String(text).slice(0, 4000),
          messageId: m.id || null,
          at: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : null
        });
      }
    }
  }

  return out;
}

/** Mask a number for logs and non-admin staff screens. */
function mask(phone) {
  const d = digits(phone);
  if (!d) return '—';
  if (d.length <= 6) return '•'.repeat(d.length);
  return `${d.slice(0, 3)}${'•'.repeat(d.length - 5)}${d.slice(-2)}`;
}

function pretty(phone) {
  const d = digits(phone);
  if (!d) return '—';
  if (d.startsWith('44') && d.length === 12) return `+44 ${d.slice(2, 6)} ${d.slice(6)}`;
  return `+${d}`;
}

module.exports = {
  digits,
  chatLink,
  sendText,
  isCloudReady,
  cloudConfig,
  verifyWebhook,
  parseWebhook,
  mask,
  pretty
};
