'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { db } = require('./db');

const LOCALE_DIR = path.join(__dirname, '..', 'locales');

const LOCALES = [
  { code: 'en', label: 'English', short: 'EN' },
  { code: 'th', label: 'ไทย', short: 'ไทย' },
  { code: 'ms', label: 'Bahasa Melayu', short: 'BM' },
  { code: 'my', label: 'မြန်မာ', short: 'မြန်မာ' },
  { code: 'id', label: 'Bahasa Indonesia', short: 'ID' }
];

const LOCALE_CODES = LOCALES.map((l) => l.code);

// Country -> default language. A default only: the visitor can always switch.
const COUNTRY_LOCALE = {
  TH: 'th',
  MY: 'ms',
  MM: 'my',
  ID: 'id'
};

let dict = loadDict();

function loadDict() {
  const out = {};
  for (const code of LOCALE_CODES) {
    const file = path.join(LOCALE_DIR, `${code}.json`);
    try {
      out[code] = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      console.error(`[i18n] could not load ${code}.json:`, err.message);
      out[code] = {};
    }
  }
  return out;
}

function applyOverrides() {
  try {
    const rows = db.prepare('SELECT locale, key, value FROM translations').all();
    for (const row of rows) {
      if (!dict[row.locale]) dict[row.locale] = {};
      setPath(dict[row.locale], row.key, row.value);
    }
  } catch {
    /* table may not exist yet on very first boot */
  }
}

function getPath(obj, key) {
  return key.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), obj);
}

function setPath(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function reload() {
  dict = loadDict();
  applyOverrides();
}

/**
 * Translate. Falls back: requested locale -> English -> the key itself.
 */
function t(locale, key, vars = {}) {
  const chosen = LOCALE_CODES.includes(locale) ? locale : 'en';
  let value = getPath(dict[chosen], key);
  if (value === undefined) value = getPath(dict.en, key);
  if (value === undefined) value = key;
  if (typeof value !== 'string') return String(value);

  return value.replace(/\{(\w+)\}/g, (m, name) =>
    vars[name] !== undefined ? String(vars[name]) : m
  );
}

/**
 * Pick a locale for this request.
 * Order: ?lang= -> URL prefix -> cookie -> country header -> Accept-Language -> en
 */
function negotiate({ queryLang, prefixLang, cookieLang, country, acceptLanguage }) {
  if (queryLang && LOCALE_CODES.includes(queryLang)) return queryLang;
  if (prefixLang && LOCALE_CODES.includes(prefixLang)) return prefixLang;
  if (cookieLang && LOCALE_CODES.includes(cookieLang)) return cookieLang;
  if (country && COUNTRY_LOCALE[country]) return COUNTRY_LOCALE[country];

  if (acceptLanguage) {
    const wanted = String(acceptLanguage)
      .split(',')
      .map((chunk) => chunk.split(';')[0].trim().toLowerCase());
    for (const tag of wanted) {
      const base = tag.split('-')[0];
      if (LOCALE_CODES.includes(base)) return base;
    }
  }
  return 'en';
}

applyOverrides();

module.exports = { t, negotiate, reload, LOCALES, LOCALE_CODES };
