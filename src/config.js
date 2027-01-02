'use strict';
/**
 * Configuration — port of AlexaxMusic's config.py to the WhatsApp bot.
 * All values come from the environment (.env). Units match the Telegram bot:
 * DURATION_LIMIT is configured in minutes and converted to seconds here.
 */
const fs = require('fs');
const path = require('path');

function envBool(name, def = false) {
  const v = process.env[name];
  if (v === undefined) return def;
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}
function envInt(name, def) {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : def;
}
function envList(name) {
  return (process.env[name] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Bundled asset under the project root, or '' when not shipped/present. */
function bundledImg(rel) {
  const p = path.join(__dirname, '..', rel);
  try {
    return fs.statSync(p).isFile() ? p : '';
  } catch {
    return '';
  }
}

/**
 * Bare digit identity from any WhatsApp identifier form:
 *   "94771234567" | "94771234567@s.whatsapp.net" | "94771234567:12@s.whatsapp.net"
 *   | "123456789012345@lid" | "123456789012345:3@lid"
 * Device suffixes (":12") and domains are stripped. Handles both JID
 * (phone-number addressing) and LID (privacy-id addressing) formats —
 * the same normalisation alexa-v3 applies to Owner_nb / Owner_id.
 */
function digitsOf(v) {
  if (!v) return '';
  const s = String(v).trim();
  const user = s.includes('@') ? s.split('@')[0] : s;
  return user.split(':')[0].replace(/[^0-9]/g, '');
}
/** Phone-number digits from a number/JID/LID (historical bot-wide helper). */
function toNumberId(v) {
  return digitsOf(v);
}
/** LID digits from a lid JID or bare lid id. */
function toLidId(v) {
  return digitsOf(v);
}

/**
 * Split env identity lists into phone numbers and LIDs.
 * alexa-v3 convention: the "*_NUMBER" list holds phone numbers, the
 * "*_LID" list holds platform LIDs (bare digits, "@lid" optional).
 * Entries explicitly suffixed "@lid" / "@s.whatsapp.net" are routed to
 * the matching list regardless of which variable they came from.
 */
function splitIdentities(numberList, lidList) {
  const numbers = [];
  const lids = [];
  const push = (raw, fallback) => {
    const s = String(raw || '').trim();
    if (!s) return;
    const d = digitsOf(s);
    if (!d) return;
    if (s.endsWith('@lid')) lids.push(d);
    else if (s.endsWith('@s.whatsapp.net')) numbers.push(d);
    else if (fallback === 'lid') lids.push(d);
    else numbers.push(d);
  };
  for (const item of numberList || []) push(item, 'number');
  for (const item of lidList || []) push(item, 'lid');
  return { numbers: [...new Set(numbers)], lids: [...new Set(lids)] };
}

const ROOT = path.join(__dirname, '..');

// Owner/sudo identities in BOTH addressing formats (phone JID + LID),
// mirroring alexa-v3's Owner_nb (number) + Owner_id (LID) pair.
const ownerIds = splitIdentities(envList('OWNER_NUMBER'), envList('OWNER_LID'));
const sudoIds = splitIdentities(envList('SUDO_NUMBERS'), envList('SUDO_LIDS'));

/** True when the given phone digits / LID digits belong to an env owner. */
function isOwnerIdentity(numberDigits, lidDigits) {
  return (
    (!!numberDigits && ownerIds.numbers.includes(numberDigits)) ||
    (!!lidDigits && ownerIds.lids.includes(lidDigits))
  );
}
/** True when the given phone digits / LID digits belong to env sudoers. */
function isSudoEnvIdentity(numberDigits, lidDigits) {
  return (
    (!!numberDigits && sudoIds.numbers.includes(numberDigits)) ||
    (!!lidDigits && sudoIds.lids.includes(lidDigits))
  );
}

const config = {
  root: ROOT,

  // WhatsApp session
  authDir: path.resolve(ROOT, process.env.WA_AUTH_DIR || './auth_state'),
  waNumber: toNumberId(process.env.WA_NUMBER || ''),
  pairing: envBool('WA_PAIRING', false),

  // People (both JID phone numbers and LIDs — see splitIdentities above)
  ownerNumbers: ownerIds.numbers,
  ownerLids: ownerIds.lids,
  ownerNumber: ownerIds.numbers[0] || '',
  ownerLid: ownerIds.lids[0] || '',
  sudoNumbers: sudoIds.numbers,
  sudoLids: sudoIds.lids,
  loggerChatJid: process.env.LOGGER_CHAT_JID || '',

  // Behaviour (AlexaxMusic parity)
  botName: process.env.MUSIC_BOT_NAME || 'Alexa WA Music',
  prefixes: envList('COMMAND_PREFIXES').length ? envList('COMMAND_PREFIXES') : ['!', '/'],
  durationLimitSec: envInt('DURATION_LIMIT_MIN', 60) * 60,
  queueLimit: envInt('QUEUE_LIMIT', 20),
  playlistLimit: envInt('PLAYLIST_LIMIT', 20),
  videoPlay: envBool('VIDEO_PLAY', true),
  autoEndIdleSec: envInt('AUTO_END_IDLE_SEC', 0),
  autoAnswerCalls: envBool('AUTO_ANSWER_CALLS', false),
  // Call-audio quality preset (baileys-mod streamAudio/append audioQuality).
  // Default 'music-hd'; owner can override live with !quality (persisted
  // in the store, which wins over this env value).
  audioPreset: (process.env.AUDIO_PRESET || process.env.CALL_AUDIO_PRESET || 'music-hd').trim().toLowerCase(),
  rejectIncomingCalls: envBool('REJECT_INCOMING_CALLS', false),
  // !start / !ping images: env URL or local path wins; otherwise the
  // bundled bot artwork in ./assets ships as the default.
  startImg: process.env.START_IMG || bundledImg('assets/bot-banner.jpg'),
  pingImg: process.env.PING_IMG || bundledImg('assets/bot-logo.jpg'),

  // yt-dlp (YouTube backend; replaced lunyx-dl)
  // Binary location is hardcoded in src/ytdlp.js
  // (<project>/bin/yt-dlp[.exe], auto-downloaded by postinstall).
  // YTDLP_* env names are current; legacy LUNYX_* names still honored as
  // fallback so existing .env files keep working.
  ytdlpAudioFormat: (process.env.YTDLP_AUDIO_FORMAT || process.env.LUNYX_AUDIO_FORMAT || 'opus').toLowerCase(),
  // Signed-in YouTube cookies source links (e.g. GitHub Gist raw cookies.txt
  // exports), comma-separated. Downloaded + merged into the yt-dlp cookies
  // file at boot / every 6h / on !ytcookies / on sign-in failures.
  cookiesUrls: envList('YT_COOKIES_URLS'),
  // Where the merged cookies file lives (yt-dlp --cookies). Hardcoded
  // project-local by default; YT_COOKIES_FILE overrides (tests, odd setups).
  cookiesFile: process.env.YT_COOKIES_FILE || path.join(ROOT, 'data', 'cookies.txt'),
  ytdlpVideoFormat:
    process.env.YTDLP_VIDEO_FORMAT ||
    process.env.LUNYX_VIDEO_FORMAT ||
    `bestvideo[height<=${envInt('MAX_HEIGHT', 720)}]+bestaudio/best[height<=${envInt('MAX_HEIGHT', 720)}]/best`,
  maxHeight: envInt('MAX_HEIGHT', 720),
  downloadDir: path.resolve(ROOT, process.env.DOWNLOAD_DIR || './downloads'),
  ytdlpTimeoutMs: envInt(
    'YTDLP_TIMEOUT_MS',
    Number.isFinite(parseInt(process.env.LUNYX_TIMEOUT_MS ?? '', 10))
      ? parseInt(process.env.LUNYX_TIMEOUT_MS, 10)
      : 600000
  ),
  ytdlpConcurrency: Math.max(
    1,
    envInt(
      'YTDLP_CONCURRENCY',
      Number.isFinite(parseInt(process.env.LUNYX_CONCURRENCY ?? '', 10))
        ? parseInt(process.env.LUNYX_CONCURRENCY, 10)
        : 2
    )
  ),
  searchCount: envInt('SEARCH_COUNT', 5),

  // TV channel list URL is hardcoded in src/tv.js (AlexaxMusic feed,
  // auto-refreshed every 30 minutes) — intentionally not env-configurable.

  // Misc
  port: envInt('PORT', 0),
  logLevel: process.env.LOG_LEVEL || 'info',
  storeFile: path.resolve(ROOT, process.env.STORE_FILE || './data/db.json'),
  logFile: path.join(ROOT, 'log.txt'),
};

module.exports = {
  config,
  envBool,
  envInt,
  envList,
  toNumberId,
  toLidId,
  digitsOf,
  splitIdentities,
  isOwnerIdentity,
  isSudoEnvIdentity,
  ROOT,
};
