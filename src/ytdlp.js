'use strict';
/**
 * YouTube backend — yt-dlp (replaces the previous lunyx-dl backend; the
 * exported API intentionally mirrors the old module so sources/commands/
 * player keep working unchanged).
 *
 *   search(query)          yt-dlp -J --flat-playlist ytsearchN:<q>
 *   getInfo(url)           yt-dlp -J <url>            (same shape as before)
 *   downloadAudio/Video    yt-dlp -x / -f …           (cached in downloadDir)
 *   downloadPlaylistAudio  yt-dlp --playlist-items …  (--print after_move)
 *   cookies                --cookies <cookiesFile> when present; the file
 *                            is maintained from YT_COOKIES_URLS gist links
 *                            (boot / 6h / !ytcookies / on sign-in failures)
 *
 * Binary: <project>/bin/yt-dlp[.exe], auto-downloaded by postinstall
 * (scripts/install-ytdlp.mjs, pinned + SHA-256 verified). No config/env
 * override for the path. Progress goes to stdout ("[download] 45.0% …"
 * with --newline); errors to stderr.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { config } = require('./config');
const { Semaphore, formatDuration } = require('./util');

let logger = console;
function setLogger(l) {
  logger = l;
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_URL_RE =
  /^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/|playlist\?list=)|youtu\.be\/)([A-Za-z0-9_-]{11}|PL[A-Za-z0-9_-]+)(?:[?&][^\s]*)?$/i;

/** yt-dlp binary — HARDCODED to <project>/bin with the OS-correct name. */
function ytdlpBinPath() {
  const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  return path.join(config.root, 'bin', exe);
}

function binExists() {
  return fs.existsSync(ytdlpBinPath());
}

function isYouTubeUrl(value) {
  return !!value && (YT_URL_RE.test(value.trim()) || VIDEO_ID_RE.test(value.trim()));
}

function extractVideoId(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (VIDEO_ID_RE.test(s)) return s;
  const m = s.match(YT_URL_RE);
  if (m && VIDEO_ID_RE.test(m[1])) return m[1];
  const short = s.match(/[?&]v=([A-Za-z0-9_-]{11})/) || s.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  return short ? short[1] : null;
}

function isPlaylistUrl(value) {
  const s = String(value || '');
  return /youtube\.com\/playlist/.test(s) || /[?&]list=/.test(s);
}

function youtubeWatchUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

function thumbnailFor(id) {
  return id && VIDEO_ID_RE.test(id) ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null;
}

/** "--js-runtimes deno:<bundle>" when the installer bundled deno, else nothing. */
function jsRuntimeArgs() {
  const deno = path.join(path.dirname(ytdlpBinPath()), process.platform === 'win32' ? 'deno.exe' : 'deno');
  try {
    if (fs.statSync(deno).isFile()) return ['--js-runtimes', `deno:${deno}`];
  } catch {}
  return [];
}

/** "--cookies <file>" when a cookies file exists, else nothing. */
function cookieArgs() {
  const p = sessionPaths().cookiesPath;
  return fs.existsSync(p) ? ['--cookies', p] : [];
}

/** Directory of baileys-mod's bundled ffmpeg-static, for yt-dlp merging. */
let _ffmpegLoc;
function ffmpegLocation() {
  if (_ffmpegLoc !== undefined) return _ffmpegLoc;
  _ffmpegLoc = null;
  try {
    _ffmpegLoc = path.dirname(require.resolve('ffmpeg-static'));
  } catch {}
  return _ffmpegLoc;
}
function ffmpegArgs() {
  const loc = ffmpegLocation();
  return loc ? ['--ffmpeg-location', loc] : [];
}

function parseProgress(piece) {
  const m = String(piece || '').match(/(\d+(?:\.\d+)?)%/);
  return m ? parseFloat(m[1]) : null;
}

/** File paths yt-dlp reported (saved:/Destination:/Merging formats into). */
function parseSavedPaths(text) {
  const out = [];
  for (const line of String(text || '').split(/\r|\n/)) {
    const m = line.match(/(?:^saved:\s*|Destination:\s*|Merging formats into\s*"?)(.+)$/);
    if (m) out.push(m[1].trim().replace(/"$/, ''));
  }
  return out;
}

function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Meaningful last lines of yt-dlp output for error messages: split on
 * \r too (progress segments), strip ANSI, drop progress-only segments,
 * de-duplicate consecutive repeats.
 */
function errorTail(text, maxLines = 3) {
  const lines = String(text || '')
    .split(/\r|\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim())
    .filter((l) => l && !/^\d+(?:\.\d+)?%/.test(l) && !/^\[download\]\s*\d+(?:\.\d+)?%/.test(l));
  const deduped = lines.filter((l, i) => l !== lines[i - 1]);
  // Prefer the actual ERROR line(s) over leading WARNING chatter.
  const errors = deduped.filter((l) => /^ERROR:/.test(l));
  const pick = errors.length ? errors : deduped;
  return pick.slice(-maxLines).join('\n');
}

class YtdlpError extends Error {
  constructor(message, { stdout = '', stderr = '' } = {}) {
    super(message);
    this.name = 'YtdlpError';
    this.stdout = stdout;
    this.stderr = stderr;
    // YouTube wants a signed-in session (bot check / cookies expired):
    // refreshing cookies from the gist links and retrying usually fixes it.
    this.needsLogin = /sign in|login|cookies|bot|confirm|consent|403|rate.?limit|unusual traffic/i.test(
      message + '\n' + stderr
    );
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function runYtdlp(args, { timeoutMs = config.ytdlpTimeoutMs, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const bin = ytdlpBinPath();
    // yt-dlp needs a JS runtime (deno) for YouTube challenge solving;
    // the installer bundles one next to the yt-dlp binary in ./bin.
    const allArgs = args.includes('--js-runtimes') ? args : [...jsRuntimeArgs(), ...args];
    let child;
    try {
      child = spawn(bin, allArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(new YtdlpError(`failed to spawn ${bin}: ${e.message}`));
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new YtdlpError(`yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s`, { stdout, stderr }));
    }, timeoutMs);

    const feedProgress = (chunk) => {
      if (!onProgress) return;
      for (const piece of chunk.split(/\r|\n/)) {
        const pct = parseProgress(piece);
        if (pct != null) onProgress(pct);
      }
    };
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new YtdlpError(
          e.code === 'ENOENT'
            ? `yt-dlp binary not found (${bin}). Run: npm install (auto-download) or npm run setup:ytdlp`
            : `yt-dlp spawn failed: ${e.message}`,
          { stdout, stderr }
        )
      );
    });
    child.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
      feedProgress(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
      feedProgress(s);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr, code });
      else {
        const tail = errorTail(stderr || stdout);
        reject(new YtdlpError(tail || `yt-dlp exited with code ${code}`, { stdout, stderr }));
      }
    });
  });
}

async function version() {
  const { stdout } = await runYtdlp(['--version'], { timeoutMs: 15000 });
  return stdout.trim().split(/\r?\n/)[0] || '';
}

async function doctor() {
  const bin = ytdlpBinPath();
  const exists = binExists();
  let versionStr = null;
  let ok = false;
  if (exists) {
    try {
      versionStr = await version();
      ok = true;
    } catch (e) {
      versionStr = e.message;
    }
  }
  return { bin, exists, ok, version: versionStr };
}

/* ------------------------- search / info mapping ------------------------- */

function fmtViews(v) {
  return v != null ? String(v) : '';
}

/** Map one flat yt-dlp search entry to the bot's SearchResult shape. */
function mapSearchEntry(e, i) {
  const id = e?.id && VIDEO_ID_RE.test(e.id) ? e.id : null;
  const durationSec = Math.round(Number(e?.duration) || 0);
  return {
    index: i + 1,
    id,
    title: e?.title || 'Unknown title',
    channel: e?.channel || e?.uploader || '',
    duration: durationSec ? formatDuration(durationSec) : 'Live',
    durationSec,
    views: fmtViews(e?.view_count),
    url: id ? youtubeWatchUrl(id) : e?.url || '',
    thumbnail: e?.thumbnails?.[0]?.url || thumbnailFor(id),
  };
}

/** Parse `yt-dlp -J ytsearch…` JSON into SearchResult[]. */
function parseSearchJson(stdout) {
  const j = extractJson(stdout);
  const entries = Array.isArray(j?.entries) ? j.entries : [];
  return entries.filter((e) => e && VIDEO_ID_RE.test(e.id || '')).map(mapSearchEntry);
}

async function search(query, count = config.searchCount) {
  const { stdout } = await runYtdlp(
    ['-J', '--flat-playlist', '--ignore-errors', '--no-warnings', ...cookieArgs(), `ytsearch${count}:${query}`],
    { timeoutMs: 90000 }
  );
  return parseSearchJson(stdout);
}

async function getInfo(target) {
  const id = extractVideoId(target) || String(target).trim();
  const url = VIDEO_ID_RE.test(id) ? youtubeWatchUrl(id) : String(target);
  const { stdout } = await runYtdlp(['-J', '--no-playlist', '--no-warnings', ...cookieArgs(), url], {
    timeoutMs: 120000,
  });
  const j = extractJson(stdout);
  if (!j || !j.id) throw new YtdlpError('yt-dlp returned no metadata');
  const durationSec = Math.round(Number(j.duration) || 0);
  const thumbs = Array.isArray(j.thumbnails) ? j.thumbnails : [];
  return {
    id: j.id,
    title: j.title || 'Unknown title',
    channel: j.channel || j.uploader || '',
    durationSec,
    duration: durationSec ? formatDuration(durationSec) : 'Live',
    views: fmtViews(j.view_count),
    live: !!j.is_live,
    thumbnail: j.thumbnail || thumbs[thumbs.length - 1]?.url || thumbnailFor(j.id),
    url: youtubeWatchUrl(j.id),
    uploadDate: j.upload_date || '',
  };
}

/* ------------------------------ downloads -------------------------------- */

const AUDIO_EXTS = ['mp3', 'm4a', 'opus', 'webm', 'ogg', 'aac', 'flac', 'wav'];
const VIDEO_EXTS = ['mp4', 'mkv', 'webm', 'mov'];

function findCached(dir, id, exts) {
  if (!id || !VIDEO_ID_RE.test(id)) return null;
  for (const ext of exts) {
    const p = path.join(dir, `${id}.${ext}`);
    try {
      if (fs.statSync(p).isFile() && fs.statSync(p).size > 0) return p;
    } catch {}
  }
  return null;
}

const semaphore = new Semaphore(config.ytdlpConcurrency);
const inflight = new Map(); // cacheKey -> Promise<filePath> (dedupe concurrent downloads)

function downloadedFile(stdout, dir, id, exts) {
  const cached = id ? findCached(dir, id, exts) : null;
  if (cached) return cached;
  const saved = parseSavedPaths(stdout);
  for (let i = saved.length - 1; i >= 0; i--) {
    try {
      if (fs.statSync(saved[i]).isFile()) return saved[i];
    } catch {}
  }
  // Last resort: any file in dir whose basename starts with the id.
  if (id) {
    try {
      const hit = fs.readdirSync(dir).find((f) => f.startsWith(id + '.'));
      if (hit) return path.join(dir, hit);
    } catch {}
  }
  return null;
}

async function downloadAudio(target, { dir = config.downloadDir, onProgress = null } = {}) {
  const id = extractVideoId(target) || String(target).trim();
  ensureDir(dir);
  const cached = VIDEO_ID_RE.test(id) ? findCached(dir, id, AUDIO_EXTS) : null;
  if (cached) return cached;

  const key = 'audio:' + id + ':' + config.ytdlpAudioFormat;
  if (inflight.has(key)) return inflight.get(key);

  const p = withAuthRetry(
    () =>
      semaphore.run(async () => {
        const again = VIDEO_ID_RE.test(id) ? findCached(dir, id, AUDIO_EXTS) : null;
        if (again) return again;
        const tpl = path.join(dir, '%(id)s.%(ext)s');
        const { stdout } = await runYtdlp(
          [
            '-x', '--audio-format', config.ytdlpAudioFormat,
            '--no-playlist', '--newline',
            ...cookieArgs(), ...ffmpegArgs(),
            '-o', tpl, youtubeWatchUrl(id),
          ],
          { onProgress }
        );
        const file = downloadedFile(stdout, dir, id, AUDIO_EXTS);
        if (!file) throw new YtdlpError('yt-dlp finished but reported no saved file');
        return file;
      }),
    'audio download'
  ).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function downloadVideo(target, { dir = config.downloadDir, onProgress = null, selector = null } = {}) {
  const id = extractVideoId(target) || String(target).trim();
  ensureDir(dir);
  const sel = selector || config.ytdlpVideoFormat;
  const cached = VIDEO_ID_RE.test(id) ? findCached(dir, id, VIDEO_EXTS) : null;
  if (cached) return cached;

  const key = 'video:' + id + ':' + sel;
  if (inflight.has(key)) return inflight.get(key);

  const p = withAuthRetry(
    () =>
      semaphore.run(async () => {
        const again = VIDEO_ID_RE.test(id) ? findCached(dir, id, VIDEO_EXTS) : null;
        if (again) return again;
        const tpl = path.join(dir, '%(id)s.%(ext)s');
        const { stdout } = await runYtdlp(
          ['-f', sel, '--no-playlist', '--newline', ...cookieArgs(), ...ffmpegArgs(), '-o', tpl, youtubeWatchUrl(id)],
          { onProgress }
        );
        const file = downloadedFile(stdout, dir, id, VIDEO_EXTS);
        if (!file) throw new YtdlpError('yt-dlp finished but reported no saved file');
        return file;
      }),
    'video download'
  ).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function downloadPlaylistAudio(playlistUrl, limit, { dir = config.downloadDir, onProgress = null } = {}) {
  ensureDir(dir);
  // Titles first (flat, no download) so tracks get real names immediately.
  const titleById = new Map();
  try {
    const { stdout } = await runYtdlp(
      ['-J', '--flat-playlist', '--ignore-errors', '--no-warnings', ...cookieArgs(), String(playlistUrl)],
      { timeoutMs: 120000 }
    );
    const j = extractJson(stdout);
    for (const e of Array.isArray(j?.entries) ? j.entries : []) {
      if (e?.id) titleById.set(e.id, e.title || null);
    }
  } catch {}
  const tpl = path.join(dir, '%(id)s.%(ext)s');
  let stdout = '';
  try {
    ({ stdout } = await withAuthRetry(
      () =>
        runYtdlp(
          [
            '--ignore-errors',
            '--playlist-items', `1-${limit}`,
            '-x', '--audio-format', config.ytdlpAudioFormat,
            '--newline', ...cookieArgs(), ...ffmpegArgs(),
            '--print', 'after_move:filepath',
            '-o', tpl, String(playlistUrl),
          ],
          { onProgress }
        ),
      'playlist download'
    ));
  } catch (e) {
    // --ignore-errors still exits non-zero when some items failed; if the
    // run saved files before failing, use them instead of losing the lot.
    stdout = e && e.stdout ? e.stdout : '';
    if (!stdout) throw e;
  }
  const files = [];
  const seen = new Set();
  for (const line of stdout.split(/\r|\n/)) {
    const p = line.trim();
    if (!p || seen.has(p)) continue;
    try {
      if (fs.statSync(p).isFile()) {
        seen.add(p);
        files.push(p);
      }
    } catch {}
  }
  if (!files.length) throw new YtdlpError('yt-dlp saved no playlist files');
  return files.map((file) => {
    const base = path.basename(file);
    const id = base.split('.')[0];
    return { file, id: VIDEO_ID_RE.test(id) ? id : null, titleHint: VIDEO_ID_RE.test(id) ? titleById.get(id) || null : null };
  });
}

async function downloadForSend(queryOrUrl, { video = false, onProgress = null } = {}) {
  let target = String(queryOrUrl || '').trim();
  let meta = null;
  if (!isYouTubeUrl(target)) {
    const results = await search(target, 1);
    if (!results.length) return null;
    meta = results[0];
    target = meta.url;
  }
  const file = video
    ? await downloadVideo(target, { onProgress })
    : await downloadAudio(target, { onProgress });
  if (!meta) {
    try {
      meta = await getInfo(target);
    } catch {
      meta = { title: target };
    }
  }
  return { file, meta };
}

/* ------------------------- cookies (gist links) -------------------------- */

/** Legacy lunyx-dl config dir (for one-time session cleanup on !ytlogout). */
function legacyLunyxConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return path.join(xdg, 'lunyx-dl');
  const home = os.homedir();
  try {
    if (fs.statSync(path.join(home, '.config')).isDirectory()) return path.join(home, '.config', 'lunyx-dl');
  } catch {}
  return path.join(home, '.lunyx-dl');
}

function sessionPaths() {
  const cookiesPath = config.cookiesFile;
  return {
    configDir: path.dirname(cookiesPath),
    cookiesPath,
    legacyCredentialsPath: path.join(legacyLunyxConfigDir(), 'credentials.json'),
    legacyCookiesPath: path.join(legacyLunyxConfigDir(), 'cookies.txt'),
  };
}

/** Count cookie lines in the current cookies file (0 when absent). */
function cookieCountOf(p) {
  try {
    return fs
      .readFileSync(p, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith('#') && l.includes('\t')).length;
  } catch {
    return 0;
  }
}

/**
 * Snapshot of the yt-dlp cookie session state (presence/counts only —
 * cookie values never enter replies or logs).
 */
function sessionInfo() {
  const p = sessionPaths();
  const hasCookies = (() => {
    try {
      return fs.existsSync(p.cookiesPath);
    } catch {
      return false;
    }
  })();
  return {
    configDir: p.configDir,
    cookiesPath: p.cookiesPath,
    hasCookies,
    cookieCount: hasCookies ? cookieCountOf(p.cookiesPath) : 0,
    cookiesLinks: cookiesUrls().length,
  };
}

/** Delete the yt-dlp cookies file (+ legacy lunyx-dl session files). */
function clearSession() {
  const p = sessionPaths();
  const removed = [];
  for (const f of [p.cookiesPath, p.legacyCookiesPath, p.legacyCredentialsPath]) {
    try {
      fs.unlinkSync(f);
      removed.push(path.basename(f));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return { removed: [...new Set(removed)], ...sessionInfo() };
}

/**
 * Validate + write a Netscape cookies.txt as the yt-dlp session.
 * Requires real youtube.com auth cookies (SID family), not just any
 * cookie lines. Returns { ok, count?, path? }; never throws on bad input.
 */
function importCookies(text) {
  const content = String(text || '');
  let ytCount = 0;
  let hasSid = false;
  for (const line of content.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const domain = parts[0].trim().toLowerCase();
    const name = parts[5].trim();
    if (domain.includes('youtube.com')) {
      ytCount++;
      if (name === 'SID' || name === '__Secure-3PSID' || name === 'SAPISID' || name === '__Secure-1PSID') hasSid = true;
    }
  }
  if (ytCount < 3 || !hasSid) return { ok: false, count: ytCount };
  const p = sessionPaths();
  fs.mkdirSync(p.configDir, { recursive: true, mode: 0o700 });
  const tmp = p.cookiesPath + '.tmp';
  fs.writeFileSync(tmp, content.endsWith('\n') ? content : content + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p.cookiesPath);
  return { ok: true, count: ytCount, path: p.cookiesPath };
}

/** Configured cookie source URLs (comma-separated in YT_COOKIES_URLS). */
function cookiesUrls() {
  return (config.cookiesUrls || []).filter(Boolean);
}

/** Merge several Netscape cookies.txt texts; later entries win per cookie. */
function mergeCookiesTexts(texts) {
  const byKey = new Map();
  for (const text of texts) {
    for (const line of String(text || '').split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      byKey.set(`${parts[0]}\t${parts[2]}\t${parts[5]}`, line);
    }
  }
  return '# Netscape HTTP Cookie File\n' + [...byKey.values()].join('\n') + '\n';
}

const COOKIES_REFRESH_MS = 6 * 60 * 60 * 1000;
let _cookiesLastRefreshAt = 0;
let _cookiesLastUrlsKey = '';
let _cookiesTimer = null;

/**
 * Download every configured cookie link, merge, validate and import.
 * Never throws. Returns { ok, reason?, count, path?, sources?, failed[] }.
 * Non-force calls are throttled to one attempt per minute (the download
 * auto-retry path); !ytcookies passes { force: true }.
 */
async function refreshCookiesFromUrls({ force = false } = {}) {
  const urls = cookiesUrls();
  if (!urls.length) return { ok: false, reason: 'not-configured', count: 0, failed: [] };
  const urlsKey = urls.join(',');
  if (urlsKey !== _cookiesLastUrlsKey) {
    _cookiesLastUrlsKey = urlsKey;
    _cookiesLastRefreshAt = 0;
  }
  if (!force && _cookiesLastRefreshAt && Date.now() - _cookiesLastRefreshAt < 60_000) {
    return { ok: false, reason: 'throttled', count: 0, failed: [] };
  }
  _cookiesLastRefreshAt = Date.now();
  const texts = [];
  const failed = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'AlexaWA-MusicBot/1.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      texts.push(await res.text());
    } catch (e) {
      failed.push(url);
      logger.warn?.(`[ytdlp] cookie link fetch failed (${url}): ${e.message}`);
    }
  }
  if (!texts.length) return { ok: false, reason: 'fetch-failed', count: 0, failed };
  let res;
  try {
    res = importCookies(mergeCookiesTexts(texts));
  } catch (e) {
    return { ok: false, reason: 'error', error: e.message, count: 0, failed };
  }
  if (!res.ok) return { ok: false, reason: 'invalid', count: res.count, failed };
  logger.info?.(`[ytdlp] cookies refreshed from ${texts.length} link(s): ${res.count} youtube cookies (${failed.length} failed)`);
  return { ok: true, count: res.count, path: res.path, sources: texts.length, failed };
}

/** Boot prime + 6-hourly cookie-link refresh. No-op without links. */
function startCookiesAutoRefresh() {
  if (_cookiesTimer) return _cookiesTimer;
  if (!cookiesUrls().length) return null;
  refreshCookiesFromUrls().catch(() => {});
  _cookiesTimer = setInterval(() => {
    refreshCookiesFromUrls().catch(() => {});
  }, COOKIES_REFRESH_MS);
  _cookiesTimer.unref?.();
  return _cookiesTimer;
}

/**
 * Run a download attempt; on a sign-in failure (bot-check, expired
 * cookies) refresh cookies from the gist links and retry once.
 */
async function withAuthRetry(fn, label = 'download') {
  try {
    return await fn();
  } catch (e) {
    if (e && e.needsLogin && cookiesUrls().length) {
      const refreshed = await refreshCookiesFromUrls().catch(() => null);
      if (refreshed?.ok) {
        logger.warn?.(`[ytdlp] ${label}: sign-in failed — refreshed cookies from ${refreshed.sources} link(s); retrying`);
        return fn();
      }
    }
    throw e;
  }
}

module.exports = {
  setLogger,
  ytdlpBinPath,
  lunyxBinPath: ytdlpBinPath, // legacy alias
  binExists,
  isYouTubeUrl,
  extractVideoId,
  isPlaylistUrl,
  youtubeWatchUrl,
  thumbnailFor,
  VIDEO_ID_RE,
  parseProgress,
  parseSavedPaths,
  parseSearchJson,
  mapSearchEntry,
  extractJson,
  errorTail,
  YtdlpError,
  LunyxError: YtdlpError, // legacy alias
  runYtdlp,
  runLunyx: runYtdlp, // legacy alias
  version,
  search,
  getInfo,
  downloadAudio,
  downloadVideo,
  downloadPlaylistAudio,
  downloadForSend,
  findCached,
  doctor,
  sessionPaths,
  sessionInfo,
  clearSession,
  importCookies,
  cookiesUrls,
  mergeCookiesTexts,
  refreshCookiesFromUrls,
  startCookiesAutoRefresh,
  withAuthRetry,
  ffmpegLocation,
};
