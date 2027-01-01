'use strict';
/**
 * Persistent store — the WhatsApp equivalent of AlexaxMusic's MongoDB layer
 * (alexa/core/mongo.py). Default backend is a single JSON file so the bot
 * runs with zero infra; the interface (sudoers, per-group auth/settings,
 * blacklist, known chats/users, language) mirrors the Telegram db module.
 *
 * Identity note: WhatsApp senders may appear as phone JIDs
 * (9477..@s.whatsapp.net), LID JIDs (12345@lid), or both (`remoteJidAlt`).
 * We therefore key people by *phone digits when known* and always match
 * against every id a message carries (see idsOf in commands.js).
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_DB = {
  sudoers: [], // phone numbers (digits)
  blacklistChats: [], // group/user JIDs
  blacklistUsers: [], // user identity keys (digits or JID)
  knownChats: {}, // jid -> { type, name, updatedAt }
  knownUsers: {}, // key -> { name, updatedAt }
  loggerEnabled: true,
  audioPreset: null, // owner-set call-audio quality preset (!quality); null = env/default
  groups: {}, // jid -> { playModeAdminOnly, cmdDelete, lang, authUsers:[key] }
};

class Store {
  constructor(file) {
    this.file = file;
    this.db = { ...DEFAULT_DB };
    this._dirty = false;
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.db = { ...structuredClone(DEFAULT_DB), ...JSON.parse(raw) };
    } catch {
      this.db = structuredClone(DEFAULT_DB);
    }
  }

  save() {
    if (!this._dirty) return;
    this._dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      // Persistence must never crash playback.
      console.error('[store] save failed:', e.message);
    }
  }
  _mark() {
    this._dirty = true;
    // Debounce: many small writes (known chats on every message) -> one flush.
    clearTimeout(this._flushTimer);
    this._flushTimer = setTimeout(() => this.save(), 250);
  }

  // ---- sudoers ------------------------------------------------------------
  getSudoers() {
    return [...this.db.sudoers];
  }
  addSudo(num) {
    if (num && !this.db.sudoers.includes(num)) {
      this.db.sudoers.push(num);
      this._mark();
    }
  }
  delSudo(num) {
    this.db.sudoers = this.db.sudoers.filter((n) => n !== num);
    this._mark();
  }
  isSudo(num) {
    return !!num && this.db.sudoers.includes(num);
  }

  // ---- blacklist ------------------------------------------------------------
  isBlacklistedChat(jid) {
    return this.db.blacklistChats.includes(jid);
  }
  addBlacklistChat(jid) {
    if (!this.db.blacklistChats.includes(jid)) {
      this.db.blacklistChats.push(jid);
      this._mark();
    }
  }
  delBlacklistChat(jid) {
    this.db.blacklistChats = this.db.blacklistChats.filter((c) => c !== jid);
    this._mark();
  }
  isBlacklistedUser(key) {
    return !!key && this.db.blacklistUsers.includes(key);
  }
  addBlacklistUser(key) {
    if (key && !this.db.blacklistUsers.includes(key)) {
      this.db.blacklistUsers.push(key);
      this._mark();
    }
  }
  delBlacklistUser(key) {
    this.db.blacklistUsers = this.db.blacklistUsers.filter((c) => c !== key);
    this._mark();
  }

  // ---- per-group settings ---------------------------------------------------
  group(jid) {
    let g = this.db.groups[jid];
    if (!g) {
      g = { playModeAdminOnly: false, cmdDelete: false, lang: 'en', authUsers: [] };
      this.db.groups[jid] = g;
      this._mark();
    }
    return g;
  }
  getLang(jid) {
    return this.group(jid).lang || 'en';
  }
  setLang(jid, lang) {
    this.group(jid).lang = lang;
    this._mark();
  }
  getPlayMode(jid) {
    return !!this.group(jid).playModeAdminOnly;
  }
  setPlayMode(jid, v) {
    this.group(jid).playModeAdminOnly = !!v;
    this._mark();
  }
  getCmdDelete(jid) {
    return !!this.group(jid).cmdDelete;
  }
  setCmdDelete(jid, v) {
    this.group(jid).cmdDelete = !!v;
    this._mark();
  }
  isAuth(jid, key) {
    return !!key && (this.group(jid).authUsers || []).includes(key);
  }
  addAuth(jid, key) {
    const g = this.group(jid);
    g.authUsers = g.authUsers || [];
    if (!g.authUsers.includes(key)) {
      g.authUsers.push(key);
      this._mark();
    }
  }
  delAuth(jid, key) {
    const g = this.group(jid);
    g.authUsers = (g.authUsers || []).filter((k) => k !== key);
    this._mark();
  }

  // ---- logger toggle ---------------------------------------------------------
  getLoggerEnabled() {
    return this.db.loggerEnabled !== false;
  }
  setLoggerEnabled(v) {
    this.db.loggerEnabled = !!v;
    this._mark();
  }

  // ---- call audio preset (owner-set via !quality) ---------------------------
  getAudioPreset() {
    return this.db.audioPreset || null;
  }
  setAudioPreset(v) {
    this.db.audioPreset = v || null;
    this._mark();
  }

  // ---- known chats / users (stats) ------------------------------------------
  noteChat(jid, type, name) {
    if (!jid) return;
    this.db.knownChats[jid] = { type: type || '', name: name || '', updatedAt: Date.now() };
    this._mark();
  }
  noteUser(key, name) {
    if (!key) return;
    this.db.knownUsers[key] = { name: name || '', updatedAt: Date.now() };
    this._mark();
  }
  getKnownChats() {
    return Object.keys(this.db.knownChats);
  }
  getKnownUsers() {
    return Object.keys(this.db.knownUsers);
  }
}

module.exports = { Store, DEFAULT_DB };
