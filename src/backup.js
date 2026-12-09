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

module.exports = { buildBackup, backupBuffer };
