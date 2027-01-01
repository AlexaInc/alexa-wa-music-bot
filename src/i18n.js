'use strict';
/**
 * i18n — port of AlexaxMusic's locales system (12 JSON files + lang plugin).
 * Ships with `en` (full) and `si` (Sinhala); drop in any other locale JSON
 * from AlexaxMusic's alexa/locales/ and it will be picked up. Missing keys
 * fall back to English, then to the key name.
 */
const fs = require('fs');
const path = require('path');

const LOCALES_DIR = path.join(__dirname, 'locales');
const locales = {};

function loadLocales() {
  if (!fs.existsSync(LOCALES_DIR)) return;
  for (const f of fs.readdirSync(LOCALES_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      locales[f.replace(/\.json$/, '')] = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, f), 'utf8'));
    } catch (e) {
      console.error(`[i18n] failed to load ${f}:`, e.message);
    }
  }
  if (!locales.en) locales.en = {};
}
loadLocales();

function availableLangs() {
  return Object.keys(locales).sort();
}

/** t('play_queued', 'en', {position: 2, ...}) with {name} placeholders. */
function t(key, lang, vars = {}) {
  let str = locales[lang]?.[key] ?? locales.en?.[key] ?? key;
  for (const [k, v] of Object.entries(vars)) {
    str = String(str).replaceAll(`{${k}}`, v == null ? '' : String(v));
  }
  return str;
}

module.exports = { t, availableLangs };
