'use strict';
/**
 * Source resolution — port of AlexaxMusic's play pipeline
 * (plugins/play.py + helpers/_play.py checkUB + core/youtube.py):
 *
 *   Telegram: /play <query|yt-url|playlist> [-f] [reply-to-audio]
 *             -> yt.search() metadata -> queue -> yt.download() on play
 *   WhatsApp: !play <query|yt-url|playlist|direct-url> [-f]
 *             -> lunyx search/--info metadata -> queue -> lunyx download
 *
 * A *Track* is the metadata object carried in the queue:
 *   { id, title, channel, duration, durationSec, url, thumbnail,
 *     kind: 'youtube-audio'|'youtube-video'|'direct'|'radio'|'tv'|'file',
 *     video, live, requestedBy, requestedByName, filePath, streamSource }
 * `filePath` is filled by ensurePlayable() (lunyx download) right before the
 * track is appended to the baileys-mod session queue. Live/direct tracks
 * stream in place (ffmpeg reads the URL — same as pytgcalls media streams).
 */
const fs = require('fs');
const lunyx = require('./lunyx');
const { config } = require('./config');
const { truncate } = require('./util');

let logger = console;
function setLogger(l) {
  logger = l;
}

function makeTrack(partial) {
  return {
    id: partial.id || null,
    title: partial.title || 'Unknown title',
    channel: partial.channel || '',
    duration: partial.duration || (partial.durationSec ? undefined : 'Live'),
    durationSec: partial.durationSec || 0,
    url: partial.url || '',
    thumbnail: partial.thumbnail || null,
    kind: partial.kind || 'direct',
    video: !!partial.video,
    live: !!partial.live,
    requestedBy: partial.requestedBy || '',
    requestedByName: partial.requestedByName || '',
    filePath: partial.filePath || null,
    streamSource: partial.streamSource || null,
    _onProgress: null,
  };
}

function trackFromInfo(info, { video = false, requestedBy = '', requestedByName = '' } = {}) {
  return makeTrack({
    id: info.id,
    title: info.title,
    channel: info.channel,
    duration: info.duration,
    durationSec: info.durationSec,
    url: info.url,
    thumbnail: info.thumbnail || lunyx.thumbnailFor(info.id),
    kind: video ? 'youtube-video' : 'youtube-audio',
    video,
    live: info.live,
    requestedBy,
    requestedByName,
  });
}

function trackFromSearchResult(r, { video = false, requestedBy = '', requestedByName = '' } = {}) {
  return makeTrack({
    id: r.id,
    title: r.title,
    channel: r.channel,
    duration: r.duration,
    durationSec: r.durationSec,
    url: r.url,
    thumbnail: r.thumbnail,
    kind: video ? 'youtube-video' : 'youtube-audio',
    video,
    requestedBy,
    requestedByName,
  });
}

/** Page URLs that are NOT directly streamable by ffmpeg. */
const UNSUPPORTED_PAGE_HOSTS = [
  'spotify.com',
  'open.spotify.com',
  'music.apple.com',
  'soundcloud.com',
  'resso.com',
  'instagram.com',
  'facebook.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
];

function classifyInput(arg) {
  const value = String(arg || '').trim();
  if (!value) return { type: 'empty' };
  if (lunyx.isPlaylistUrl(value) && /^https?:\/\//i.test(value)) {
    // A watch URL with &list= is a single video unless it's a pure playlist URL.
    if (!lunyx.extractVideoId(value) || /youtube\.com\/playlist/.test(value)) {
      return { type: 'playlist', url: value };
    }
  }
  if (/^https?:\/\//i.test(value)) {
    if (lunyx.isYouTubeUrl(value)) return { type: 'youtube', url: value };
    let host = '';
    try {
      host = new URL(value).hostname.toLowerCase();
    } catch {}
    if (UNSUPPORTED_PAGE_HOSTS.some((h) => host === h || host.endsWith('.' + h))) {
      return { type: 'unsupported', url: value };
    }
    return { type: 'direct', url: value };
  }
  if (lunyx.VIDEO_ID_RE.test(value)) return { type: 'youtube', url: value };
  // local file path (owner testing with !play ./song.mp3 inside the bot host)
  if (/^[\w./\\~-]+\.(mp3|m4a|opus|ogg|wav|flac|mp4|mkv|webm|m3u8?)$/i.test(value) && fs.existsSync(value)) {
    return { type: 'file', path: value };
  }
  return { type: 'query', query: value };
}

/**
 * Resolve a !play argument to a queueable Track (metadata only; the media
 * file is fetched by ensurePlayable). For playlists, returns
 * { playlist: [Track...] } with files already downloaded by lunyx.
 */
async function resolvePlayInput(arg, { video = false, requestedBy = '', requestedByName = '' } = {}) {
  const c = classifyInput(arg);
  switch (c.type) {
    case 'empty':
      return null;
    case 'unsupported': {
      const err = new Error('unsupported');
      err.code = 'UNSUPPORTED';
      err.url = c.url;
      throw err;
    }
    case 'youtube': {
      const info = await lunyx.getInfo(c.url);
      return { track: trackFromInfo(info, { video, requestedBy, requestedByName }) };
    }
    case 'query': {
      const results = await lunyx.search(c.query, 1);
      if (!results.length) return null;
      return { track: trackFromSearchResult(results[0], { video, requestedBy, requestedByName }) };
    }
    case 'direct': {
      const isHls = /\.m3u8(\?|$)/i.test(c.url);
      return {
        track: makeTrack({
          id: 'direct:' + c.url,
          title: truncate(c.url, 80),
          url: c.url,
          kind: 'direct',
          video: video || /\.mp4(\?|$)/i.test(c.url),
          live: isHls,
          streamSource: c.url,
          requestedBy,
          requestedByName,
        }),
      };
    }
    case 'file': {
      return {
        track: makeTrack({
          id: 'file:' + c.path,
          title: c.path.split(/[\\/]/).pop(),
          url: c.path,
          kind: 'file',
          video: /\.(mp4|mkv|webm)$/i.test(c.path),
          filePath: c.path,
          requestedBy,
          requestedByName,
        }),
      };
    }
    case 'playlist': {
      const items = await lunyx.downloadPlaylistAudio(c.url, config.playlistLimit);
      const tracks = items.map((it) =>
        makeTrack({
          id: it.id || 'playlist:' + pathBasename(it.file),
          title: it.titleHint || (it.id ? lunyx.youtubeWatchUrl(it.id) : pathBasename(it.file)),
          url: it.id ? lunyx.youtubeWatchUrl(it.id) : c.url,
          thumbnail: it.id ? lunyx.thumbnailFor(it.id) : null,
          kind: video ? 'youtube-video' : 'youtube-audio',
          video,
          requestedBy,
          requestedByName,
          filePath: it.file,
        })
      );
      // Fill in real titles/durations in the background (lunyx has no
      // playlist-metadata-only mode; --info per item is the workaround).
      for (const t of tracks) enrichTrack(t);
      return { playlist: tracks };
    }
    default:
      return null;
  }
}

function pathBasename(p) {
  return String(p).split(/[\\/]/).pop();
}

/** Fire-and-forget metadata enrichment for playlist items. */
function enrichTrack(track) {
  if (!track || !lunyx.VIDEO_ID_RE.test(track.id || '')) return;
  lunyx
    .getInfo(track.id)
    .then((info) => {
      track.title = info.title;
      track.channel = info.channel;
      track.duration = info.duration;
      track.durationSec = info.durationSec;
      track.live = info.live;
      track.thumbnail = info.thumbnail;
    })
    .catch(() => {});
}

/** The source string handed to baileys-mod's ffmpeg (path or URL). */
function trackSource(track) {
  return track.streamSource || track.filePath || null;
}

/**
 * Make a track playable: download YouTube media via lunyx-dl (cached),
 * pass live/direct/file sources straight through. Idempotent.
 */
async function ensurePlayable(track, onProgress = null) {
  if (!track) throw new Error('no track');
  const progress = onProgress || track._onProgress || null;
  if (track.kind === 'youtube-audio') {
    if (!track.filePath) track.filePath = await lunyx.downloadAudio(track.id || track.url, { onProgress: progress });
  } else if (track.kind === 'youtube-video') {
    if (!track.filePath) track.filePath = await lunyx.downloadVideo(track.id || track.url, { onProgress: progress });
  } else if (track.kind === 'direct' || track.kind === 'radio' || track.kind === 'tv') {
    track.streamSource = track.streamSource || track.url;
    track.filePath = track.filePath || track.streamSource;
  } else if (track.kind === 'file') {
    if (!track.filePath || !fs.existsSync(track.filePath)) throw new Error(`file not found: ${track.filePath}`);
  }
  if (!trackSource(track)) throw new Error('track has no playable source');
  return track;
}

/** Kick off a download early (AlexaxMusic pre-fetches the next track). */
function prepare(track) {
  if (!track || track.filePath || track.streamSource) return;
  ensurePlayable(track).catch((e) => logger.debug?.(`[sources] prefetch ${track.id} failed: ${e.message}`));
}

function isLive(track) {
  return !!track && (track.live || track.kind === 'radio' || track.kind === 'tv' || (track.durationSec === 0 && (track.kind === 'direct')));
}

module.exports = {
  setLogger,
  makeTrack,
  trackFromInfo,
  trackFromSearchResult,
  classifyInput,
  resolvePlayInput,
  ensurePlayable,
  trackSource,
  prepare,
  enrichTrack,
  isLive,
};
