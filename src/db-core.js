'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const GIFT_DIR = path.join(DATA_DIR, 'gifts');

let _db = null;
let _mode = 'node';

function wrapNodeDb(nodeDb) {
  return {
    _mode: 'node',
    exec(sql) { nodeDb.exec(sql); },
    prepare(sql) {
      const stmt = nodeDb.prepare(sql);
      return {
        get(...args) { return stmt.get(...args); },
        all(...args) { return stmt.all(...args); },
        run(...args) { return stmt.run(...args); }
      };
    }
  };
}

function wrapD1(d1) {
  const wrapStmt = (stmt) => ({
    async get(...args) { return await stmt.bind(...args).first(); },
    async all(...args) { const r = await stmt.bind(...args).all(); return (r && r.results) || []; },
    async run(...args) { return await stmt.bind(...args).run(); }
  });
  return {
    _mode: 'd1',
    async exec(sql) { await d1.exec(sql); },
    prepare(sql) { return wrapStmt(d1.prepare(sql)); }
  };
}

function initNodeDb() {
  if (_db) return _db;
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(GIFT_DIR, { recursive: true });
  const nodeDb = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
  nodeDb.exec('PRAGMA journal_mode = WAL;');
  nodeDb.exec('PRAGMA foreign_keys = ON;');
  nodeDb.exec('PRAGMA busy_timeout = 5000;');
  _db = wrapNodeDb(nodeDb);
  _mode = 'node';
  return _db;
}

function initD1(d1) {
  _db = wrapD1(d1);
  _mode = 'd1';
  return _db;
}

function getDb() {
  if (_db) return _db;
  return initNodeDb();
}

function isD1() { return _mode === 'd1'; }

const db = new Proxy({}, {
  get(_, prop) {
    const real = getDb();
    const v = real[prop];
    if (typeof v === 'function') return v.bind(real);
    return v;
  }
});

module.exports = { db, getDb, initNodeDb, initD1, isD1, DATA_DIR, GIFT_DIR, ROOT };
