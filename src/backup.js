'use strict';

const { db } = require('./db');

function buildBackup() {
  return {
    exported_at: new Date().toISOString(),
    settings: db.prepare('SELECT * FROM settings').all(),
    marketers: db.prepare('SELECT * FROM marketers').all(),
    signups: db.prepare('SELECT * FROM signups').all(),
    claims: db.prepare('SELECT * FROM claims').all(),
    support_messages: db.prepare('SELECT * FROM support_messages').all()
  };
}

function backupBuffer() {
  return Buffer.from(JSON.stringify(buildBackup(), null, 2));
}

function sendTelegramBackup(reason = 'Automatic') {
  try {
    const telegram = require('./telegram');
    if (!telegram.isConfigured()) return;
    const buf = backupBuffer();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    telegram
      .sendDocument(buf, `little-lantern-backup-${stamp}.json`, `${reason} Little Lantern backup. Restore in Admin → Settings or forward this file back to the bot.`)
      .catch((err) => console.error('[backup] telegram send failed:', err.message));
  } catch (err) {
    console.error('[backup] build failed:', err.message);
  }
}

module.exports = { buildBackup, backupBuffer, sendTelegramBackup };
