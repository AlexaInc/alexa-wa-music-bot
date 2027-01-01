'use strict';
/**
 * Live TV channels — port of AlexaxMusic's helpers/tv.py.
 * The Telegram bot fetches the verified channel list from
 * AlexaInc/AlexaxMusic/tv-channels.json (id/title/category/manifest/
 * thumbnail per channel) and streams the HLS manifest into the call.
 * WhatsApp has no inline-button menus, so the port is text-based:
 *   !tv              -> list (first 40, "N channels total")
 *   !tv <search>     -> first channel matching title/id/category
 * Streaming is identical: ffmpeg (inside baileys-mod) reads the .m3u8.
 *
 * The channel-list URL is HARDCODED (AlexaxMusic's verified feed) and the
 * list auto-refreshes in the background every 30 minutes, so new/changed
 * channels appear without a restart. A failed refresh keeps serving the
 * last good list instead of breaking !tv.
 */

// Hardcoded on purpose — do not move to .env (owner requirement).
const TV_CHANNELS_URL =
  'https://raw.githubusercontent.com/AlexaInc/AlexaxMusic/master/tv-channels.json';
const REFRESH_MS = 30 * 60 * 1000; // 30 minutes
const TTL_MS = REFRESH_MS;

let logger = console;
function setLogger(l) {
  logger = l;
}

let cache = null; // { at, channels }
let refreshing = null; // in-flight refresh promise (de-duplication)
let refreshTimer = null;

async function fetchChannels({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.channels;
  if (refreshing) {
    // Another caller is already refreshing; serve cache if we have it,
    // otherwise join the in-flight fetch.
    if (cache && !force) return cache.channels;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      const res = await fetch(TV_CHANNELS_URL, {
        headers: { 'User-Agent': 'AlexaWA-MusicBot/1.0' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`TV channel list HTTP ${res.status}`);
      const channels = await res.json();
      if (!Array.isArray(channels)) throw new Error('TV channel list is not an array');
      cache = { at: Date.now(), channels };
      logger.info?.(`[tv] loaded ${channels.length} channels`);
      return channels;
    } catch (e) {
      if (cache) {
        logger.warn?.(`[tv] refresh failed (${e.message}) — serving stale list (${cache.channels.length} channels)`);
        return cache.channels;
      }
      throw e;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Background auto-refresh every 30 minutes (called once at boot). */
function startAutoRefresh() {
  if (refreshTimer) return refreshTimer;
  // Prime the cache now so the first !tv is instant, then keep it fresh.
  fetchChannels().catch((e) => logger.warn?.(`[tv] initial load failed: ${e.message}`));
  refreshTimer = setInterval(() => {
    fetchChannels({ force: true }).catch((e) => logger.warn?.(`[tv] auto-refresh failed: ${e.message}`));
  }, REFRESH_MS);
  refreshTimer.unref?.();
  return refreshTimer;
}

function stopAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
}

function searchChannels(channels, query, limit = 40) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return channels.slice(0, limit);
  return channels
    .filter(
      (c) =>
        String(c.title || '').toLowerCase().includes(q) ||
        String(c.id || '').toLowerCase().includes(q) ||
        String(c.category || '').toLowerCase().includes(q)
    )
    .slice(0, limit);
}

function findChannel(channels, query) {
  const hits = searchChannels(channels, query, 1);
  return hits[0] || null;
}

function categories(channels) {
  return [...new Set(channels.map((c) => c.category).filter(Boolean))].sort();
}

module.exports = {
  TV_CHANNELS_URL,
  REFRESH_MS,
  fetchChannels,
  searchChannels,
  findChannel,
  categories,
  startAutoRefresh,
  stopAutoRefresh,
  setLogger,
};
