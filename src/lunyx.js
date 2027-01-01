'use strict';
/**
 * lunyx-dl wrapper — the YouTube backend.
 *
 * Replaces AlexaxMusic's ytdlgo/yt-dlp stack (alexa/core/youtube.py) with
 * AlexaInc/lunyx-dl v1.0.0 (https://github.com/AlexaInc/lunyx-dl), a single
 * static Go binary speaking the InnerTube API directly. It embeds its own
 * FFmpeg and signature solver.
 *
 * CLI surface used here (verified against lunyx-dl main.go):
 *   lunyx-dl search "<query>" --count N     -> text table:
 *        #   ID           LENGTH  CHANNEL                TITLE
 *        1   dQw4w9WgXcQ  3:33    Some Channel           Never Gonna…
 *   lunyx-dl --info <url|id>                -> JSON {id,title,author,
 *        duration_seconds,views,upload_date,live,thumbnail,formats}
 *   lunyx-dl -x --audio-format <fmt> -o '<dir>/%(id)s.%(ext)s' <url>   audio only
 *   lunyx-dl -f '<selector>' -o '<dir>/%(id)s.%(ext)s' <url>           video
 *   lunyx-dl --playlist-items 1-N -x -o <tpl> <playlist-url>           playlist
 *   Every download ends with a stdout line:  saved: <path>
 *   Progress goes to *stderr* ("  45.0%  1.2MB/2.7MB  … ETA …"), stdout is
 *   kept clean except title/playlist lines and the final `saved:` line.
 *
 * Sign-in: `lunyx-dl login` (Google OAuth device flow) mints a session that
 * every later run reuses — no cookie files. When YouTube bot-checks an
 * anonymous run, downloads fail; we surface a "run lunyx login" hint.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { config } = require('./config');
const { Semaphore, parseDuration } = require('./util');

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_URL_RE =
  /^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/|playlist\?list=)|youtu\.be\/)([A-Za-z0-9_-]{11}|PL[A-Za-z0-9_-]+)(?:[?&][^\s]*)?$/i;

let logger = console;
function setLogger(l) {
  logger = l;
}

/**
 * lunyx-dl binary path — HARDCODED to <project>/bin with the OS-correct
 * executable name. No env override, no PATH lookup: the postinstall hook
 * (or `npm run setup:lunyx`) always installs into this exact location,
 * so the app auto-configures the same way on Linux/macOS/Windows.
 */
function lunyxBinPath() {
  const exe = process.platform === 'win32' ? 'lunyx-dl.exe' : 'lunyx-dl';
  return path.join(config.root, 'bin', exe);
}

/** True when the value is a bare video id, a YouTube URL, or a playlist URL. */
function isYouTubeUrl(value) {
  return !!value && (YT_URL_RE.test(value.trim()) || VIDEO_ID_RE.test(value.trim()));
}
function extractVideoId(value) {
  if (!value) return null;
  const v = value.trim();
  if (VIDEO_ID_RE.test(v)) return v;
  const m = v.match(/(?:v=|youtu\.be\/|shorts\/|live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}
function isPlaylistUrl(value) {
  return !!value && /youtube\.com\/playlist\?list=|list=[A-Za-z0-9_-]{10,}/i.test(value);
}
function youtubeWatchUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}
function thumbnailFor(id) {
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null;
}

/**
 * Parse `lunyx-dl search` table output (see PrintSearch in lunyx-dl):
 *   fmt: "%-3d  %-12s  %-7s  %-22s  %s\n"  (index, id, length, channel, title)
 * Channel and title are separated by >= 2 spaces (channel is %-22s padded;
 * channels longer than 22 chars overflow with a single separating space, so
 * we also fall back to the fixed 52-column slice).
 */
function parseSearchTable(output) {
  const results = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    const head = line.match(/^\s*(\d+)\s+([A-Za-z0-9_-]{11})\s+(\S+)\s+(.*)$/);
    if (!head) continue;
    const [, idx, id, length, rest] = head;
    let channel = '';
    let title = rest.trim();
    const sep = rest.match(/^(.*?)\s{2,}(.+)$/);
    if (sep) {
      channel = sep[1].trim();
      title = sep[2].trim();
    } else if (line.length > 52) {
      // %-22s overflowed: channel runs long, title starts at a shifted column.
      // Best effort: channel = everything up to the last double-space-ish gap.
      const gap = rest.lastIndexOf(' ');
      if (gap > 0) {
        channel = rest.slice(0, gap).trim();
        title = rest.slice(gap + 1).trim();
      }
    }
    if (title.endsWith('...')) title = title.slice(0, -3) + '…';
    results.push({
      index: parseInt(idx, 10),
      id,
      title,
      channel,
      duration: length,
      durationSec: parseDuration(length),
      views: '',
      url: youtubeWatchUrl(id),
      thumbnail: thumbnailFor(id),
    });
  }
  return results;
}

/** Parse `saved: <path>` lines (last one wins for single downloads). */
function parseSavedPaths(output) {
  const paths = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = line.match(/^saved:\s*(.+)$/);
    if (m) paths.push(m[1].trim());
  }
  return paths;
}

/** Parse progress from stderr: "  45.0%  1.2MB/2.7MB  300KB/s   ETA 0:05" */
function parseProgress(line) {
  const m = String(line).match(/(\d+(?:\.\d+)?)\s*%/);
  return m ? parseFloat(m[1]) : null;
}

/** Extract the first balanced JSON object from mixed stdout. */
function extractJson(text) {
  const start = String(text).indexOf('{');
  const end = String(text).lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(String(text).slice(start, end + 1));
  } catch {
    return null;
  }
}

class LunyxError extends Error {
  constructor(message, { stdout = '', stderr = '' } = {}) {
    super(message);
    this.name = 'LunyxError';
    this.stdout = stdout;
    this.stderr = stderr;
    this.needsLogin = /sign.?in|login|oauth|auth|cookie|bot|unusual traffic|consent/i.test(
      message + '\n' + stderr
    );
    // The user IS signed in (refresh token stored), but Google rejected
    // converting it into web session cookies at the OAuthLogin bridge:
    // stale access token in credentials.json, or the bridge blocked from
    // this server IP. lunyx-dl prints "google session: OAuthLogin HTTP
    // 403: Error=badauth" and falls back to anonymous, which then stalls.
    this.badauth = /badauth|OAuthLogin HTTP/i.test(message + '\n' + stderr);
  }
}

const semaphore = new Semaphore(config.lunyxConcurrency);
const inflight = new Map(); // cacheKey -> Promise<filePath> (dedupe, like AlexaxMusic)

function binExists() {
  return fs.existsSync(lunyxBinPath());
}

/**
 * Run lunyx-dl. Resolves {stdout, stderr, code}. Rejects LunyxError on
 * non-zero exit / spawn failure / timeout. onProgress(pct) is throttled by
 * the caller, not here.
 */
/**
 * Extract the meaningful last lines of lunyx-dl output for error messages.
 * Progress updates are \r-separated segments ("  0.0%  0B/5.1M  0B/s") —
 * splitting only on \n (the old bug) kept every segment, producing pages
 * of repeated "0.0%" lines in chat. Strip ANSI, drop progress segments,
 * de-duplicate consecutive repeats, keep the last few real lines.
 */
function errorTail(text, maxLines = 3) {
  const lines = String(text || '')
    .split(/\r|\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim())
    .filter((l) => l && !/^\d+(?:\.\d+)?%/.test(l));
  const deduped = lines.filter((l, i) => l !== lines[i - 1]);
  return deduped.slice(-maxLines).join('\n');
}

function runLunyx(args, { timeoutMs = config.lunyxTimeoutMs, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const bin = lunyxBinPath();
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(new LunyxError(`failed to spawn ${bin}: ${e.message}`));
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
      reject(new LunyxError(`lunyx-dl timed out after ${Math.round(timeoutMs / 1000)}s`, { stdout, stderr }));
    }, timeoutMs);

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new LunyxError(
          e.code === 'ENOENT'
            ? `lunyx-dl binary not found (${bin}). Run: npm run setup:lunyx`
            : `lunyx-dl spawn failed: ${e.message}`,
          { stdout, stderr }
        )
      );
    });
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
      if (onProgress) {
        // Progress updates arrive as many small \r-separated chunks.
        for (const piece of s.split(/\r|\n/)) {
          const pct = parseProgress(piece);
          if (pct != null) onProgress(pct);
        }
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr, code });
      else {
        const tail = errorTail(stderr || stdout);
        reject(new LunyxError(tail || `lunyx-dl exited with code ${code}`, { stdout, stderr }));
      }
    });
  });
}

async function version() {
  const { stdout } = await runLunyx(['--version'], { timeoutMs: 15000 });
  return stdout.trim();
}

/** Search YouTube. Returns [{index,id,title,channel,duration,durationSec,views,url,thumbnail}] */
async function search(query, count = config.searchCount) {
  const { stdout } = await runLunyx(['search', String(query), '--count', String(count)], {
    timeoutMs: 60000,
  });
  return parseSearchTable(stdout);
}

/** Metadata for one video via `--info` JSON. */
async function getInfo(target) {
  const id = extractVideoId(target) || String(target).trim();
  const url = VIDEO_ID_RE.test(id) ? youtubeWatchUrl(id) : String(target);
  const { stdout } = await runLunyx(['--info', url], { timeoutMs: 120000 });
  const j = extractJson(stdout);
  if (!j || !j.id) throw new LunyxError('lunyx-dl --info returned no metadata');
  return {
    id: j.id,
    title: j.title || 'Unknown title',
    channel: j.author || '',
    durationSec: Math.round(Number(j.duration_seconds) || 0),
    duration: formatDur(Number(j.duration_seconds) || 0),
    views: j.views != null ? String(j.views) : '',
    live: !!j.live,
    thumbnail: j.thumbnail || thumbnailFor(j.id),
    url: youtubeWatchUrl(j.id),
    uploadDate: j.upload_date || '',
  };
}
function formatDur(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

const AUDIO_EXTS = ['mp3', 'm4a', 'opus', 'webm', 'ogg', 'aac', 'flac', 'wav'];
const VIDEO_EXTS = ['mp4', 'mkv', 'webm'];

function findCached(dir, id, exts) {
  try {
    const want = config.lunyxAudioFormat;
    const candidates = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(id + '.') && exts.includes(path.extname(f).slice(1).toLowerCase()))
      .map((f) => path.join(dir, f))
      .filter((p) => {
        try {
          return fs.statSync(p).size > 0;
        } catch {
          return false;
        }
      });
  if (!candidates.length) return null;
    // Prefer the exact configured container, then mp4/mp3, then newest.
    candidates.sort((a, b) => {
      const score = (p) =>
        (path.extname(p).slice(1).toLowerCase() === want ? 2 : 0) +
        (['mp4', 'mp3'].includes(path.extname(p).slice(1).toLowerCase()) ? 1 : 0);
      return score(b) - score(a) || fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
    });
    return candidates[0];
  } catch {
    return null;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Download audio for a video id/URL into `dir` (cached, deduped).
 * Returns the saved file path. onProgress(pct 0..100).
 */
async function downloadAudio(target, { dir = config.downloadDir, onProgress = null } = {}) {
  const id = extractVideoId(target) || String(target).trim();
  ensureDir(dir);
  const cached = VIDEO_ID_RE.test(id) ? findCached(dir, id, AUDIO_EXTS) : null;
  if (cached) return cached;

  const key = 'audio:' + id + ':' + config.lunyxAudioFormat;
  if (inflight.has(key)) return inflight.get(key);

  const p = withAuthRetry(
    () =>
      semaphore.run(async () => {
        const again = VIDEO_ID_RE.test(id) ? findCached(dir, id, AUDIO_EXTS) : null;
        if (again) return again;
        const tpl = path.join(dir, '%(id)s.%(ext)s');
        const { stdout } = await runLunyx(
          ['-x', '--audio-format', config.lunyxAudioFormat, '-o', tpl, youtubeWatchUrl(id)],
          { onProgress }
        );
        const saved = parseSavedPaths(stdout);
        const file = saved[saved.length - 1];
        if (!file || !fs.existsSync(file)) {
          throw new LunyxError('lunyx-dl finished but reported no saved file');
        }
        return file;
      }),
    'audio download'
  ).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Download (muxed) video for a video id/URL. Returns saved file path. */
async function downloadVideo(target, { dir = config.downloadDir, onProgress = null, selector = null } = {}) {
  const id = extractVideoId(target) || String(target).trim();
  ensureDir(dir);
  const sel = selector || config.lunyxVideoFormat;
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
        const { stdout } = await runLunyx(['-f', sel, '-o', tpl, youtubeWatchUrl(id)], { onProgress });
        const saved = parseSavedPaths(stdout);
        const file = saved[saved.length - 1];
        if (!file || !fs.existsSync(file)) {
          throw new LunyxError('lunyx-dl finished but reported no saved file');
        }
        return file;
      }),
    'video download'
  ).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/**
 * Download a playlist's audio tracks (1..limit) into `dir`.
 * Returns [{file, id, titleHint}] in playlist order. Titles are recovered
 * from lunyx-dl's per-item "<title> — <author> (<duration>)" stdout lines;
 * full metadata can be filled in afterwards with getInfo() when needed.
 */
async function downloadPlaylistAudio(playlistUrl, limit, { dir = config.downloadDir, onProgress = null } = {}) {
  ensureDir(dir);
  const tpl = path.join(dir, '%(id)s.%(ext)s');
  const { stdout } = await withAuthRetry(
    () =>
      runLunyx(
        ['--playlist-items', `1-${limit}`, '-x', '--audio-format', config.lunyxAudioFormat, '-o', tpl, String(playlistUrl)],
        { onProgress }
      ),
    'playlist download'
  );
  const saved = parseSavedPaths(stdout);
  if (!saved.length) throw new LunyxError('lunyx-dl saved no playlist files');
  // Pair each saved file with the most recent "<title> — ..." line before it.
  const lines = stdout.split(/\r?\n/);
  const hintByFile = new Map();
  let lastTitle = null;
  let savedIdx = 0;
  for (const line of lines) {
    const sm = line.match(/^saved:\s*(.+)$/);
    if (sm) {
      hintByFile.set(sm[1].trim(), lastTitle);
      savedIdx++;
      continue;
    }
    const tm = line.match(/^(.+?)\s+—\s+.+\((?:\d+:)*\d{1,2}:\d{2}\)\s*$/);
    if (tm && !/^Playlist:/.test(line)) lastTitle = tm[1].trim();
  }
  return saved.map((file) => {
    const base = path.basename(file);
    const id = base.split('.')[0];
    return { file, id: VIDEO_ID_RE.test(id) ? id : null, titleHint: hintByFile.get(file) || null };
  });
}

/** !song/!video file sends: resolve a query to a downloaded file. */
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

async function doctor() {
  const bin = lunyxBinPath();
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

/* ------------------------------------------------------------------ */
/* lunyx-dl login session (owner command !ytlogin)                     */
/* `lunyx-dl login` prints a Google device code and then waits:        */
/*   Sign in with Google:                                              */
/*     https://www.google.com/device                                   */
/*     code: QJT-WVH-CDBM                                              */
/*   Waiting for authorization...                                      */
/* The bot keeps that process alive, hands the code to the owner in    */
/* chat, and reports success/failure when the flow finishes.           */
/* ------------------------------------------------------------------ */

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000; // device codes expire; don't hang forever

function parseLoginCode(text) {
  const m = String(text || '').match(/code:\s*([A-Za-z0-9-]+)/i);
  return m ? m[1].toUpperCase() : null;
}

let _loginProc = null;
let _loginPromise = null;
let _loginState = null;
let _loginReadyResolve = null;
let _loginTimer = null;

function loginState() {
  if (!_loginState) {
    return { running: false, code: null, url: null, startedAt: 0, done: false, ok: false, error: null, lines: [] };
  }
  return { ..._loginState, lines: [..._loginState.lines] };
}

/**
 * Start (or join) the singleton `lunyx-dl login` flow.
 * Returns { promise, ready, alreadyRunning }:
 *  - ready   resolves with loginState() once the device code line arrives
 *            (or the process exits / 20s pass without one)
 *  - promise resolves with { ok, code, state } when the flow ends
 */
function startLogin({ onLine = null } = {}) {
  if (_loginProc && !_loginState?.done) {
    return { promise: _loginPromise, ready: Promise.resolve(loginState()), alreadyRunning: true };
  }
  const bin = lunyxBinPath();
  _loginState = {
    running: true,
    code: null,
    url: null,
    startedAt: Date.now(),
    done: false,
    ok: false,
    error: null,
    lines: [],
  };
  const ready = new Promise((res) => (_loginReadyResolve = res));
  const readyTimer = setTimeout(() => _loginReadyResolve?.(loginState()), 20000);
  readyTimer.unref?.();

  let child;
  try {
    child = spawn(bin, ['login'], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    _loginState.running = false;
    _loginState.done = true;
    _loginState.error = `failed to spawn ${bin}: ${e.message}`;
    clearTimeout(readyTimer);
    _loginReadyResolve?.(loginState());
    _loginPromise = Promise.resolve({ ok: false, code: null, state: loginState() });
    return { promise: _loginPromise, ready, alreadyRunning: false };
  }
  _loginProc = child;

  const handleChunk = (buf) => {
    for (const piece of buf.toString().split(/\r|\n/)) {
      const line = piece.trim();
      if (!line) continue;
      _loginState.lines.push(line);
      if (_loginState.lines.length > 50) _loginState.lines.shift();
      if (!_loginState.code) {
        const c = parseLoginCode(line);
        if (c) {
          _loginState.code = c;
          clearTimeout(readyTimer);
          _loginReadyResolve?.(loginState());
        }
      }
      if (!_loginState.url && /google\.com\/device/.test(line)) _loginState.url = 'https://www.google.com/device';
      if (onLine) {
        try { onLine(line); } catch {}
      }
    }
  };
  child.stdout.on('data', handleChunk);
  child.stderr.on('data', handleChunk);

  _loginTimer = setTimeout(() => {
    logger.warn?.('[lunyx] login flow timed out after 15m — killing it');
    try { child.kill('SIGTERM'); } catch {}
  }, LOGIN_TIMEOUT_MS);
  _loginTimer.unref?.();

  _loginPromise = new Promise((resolve) => {
    child.on('error', (e) => {
      _loginState.running = false;
      _loginState.done = true;
      _loginState.ok = false;
      _loginState.error = e.code === 'ENOENT' ? `lunyx-dl binary not found (${bin}). Run: npm run setup:lunyx` : e.message;
      clearTimeout(readyTimer);
      clearTimeout(_loginTimer);
      _loginReadyResolve?.(loginState());
      if (_loginProc === child) _loginProc = null;
      resolve({ ok: false, code: null, state: loginState() });
    });
    child.on('close', (code) => {
      _loginState.running = false;
      _loginState.done = true;
      _loginState.ok = code === 0;
      if (code !== 0 && !_loginState.error) {
        const tail = _loginState.lines.slice(-2).join(' ');
        _loginState.error = tail || `lunyx-dl login exited with code ${code}`;
      }
      clearTimeout(readyTimer);
      clearTimeout(_loginTimer);
      _loginReadyResolve?.(loginState());
      if (_loginProc === child) _loginProc = null;
      resolve({ ok: code === 0, code, state: loginState() });
    });
  });

  return { promise: _loginPromise, ready, alreadyRunning: false };
}

function stopLogin() {
  const proc = _loginProc;
  if (proc) {
    try { proc.kill('SIGTERM'); } catch {}
  }
  return loginState();
}

/* ------------------------------------------------------------------ */
/* lunyx-dl session files (!ytlogin / !ytlogout / !doctor)             */
/* Mirror Go's yt.ConfigDir(): $XDG_CONFIG_HOME/lunyx-dl, else         */
/* ~/.config/lunyx-dl when ~/.config is a directory, else ~/.lunyx-dl. */
/* credentials.json = OAuth tokens from `lunyx-dl login`; cookies.txt */
/* = the web session minted from them. We only ever inspect presence  */
/* and the access-token expiry — token values never enter replies.    */
/* ------------------------------------------------------------------ */

function sessionConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return path.join(xdg, 'lunyx-dl');
  const home = os.homedir();
  try {
    if (fs.statSync(path.join(home, '.config')).isDirectory()) return path.join(home, '.config', 'lunyx-dl');
  } catch {}
  return path.join(home, '.lunyx-dl');
}

function sessionPaths() {
  const dir = sessionConfigDir();
  return {
    configDir: dir,
    credentialsPath: path.join(dir, 'credentials.json'),
    cookiesPath: path.join(dir, 'cookies.txt'),
  };
}

function sessionInfo() {
  const p = sessionPaths();
  const info = {
    configDir: p.configDir,
    credentialsPath: p.credentialsPath,
    cookiesPath: p.cookiesPath,
    hasCredentials: false,
    hasRefreshToken: false,
    hasAccessToken: false,
    accessExpiresInSec: null, // null = no token/expiry recorded; <0 = expired
    hasCookies: false,
    cookiesLinks: cookiesUrls().length,
  };
  try {
    info.hasCookies = fs.existsSync(p.cookiesPath);
  } catch {}
  try {
    const raw = JSON.parse(fs.readFileSync(p.credentialsPath, 'utf8'));
    info.hasCredentials = true;
    info.hasRefreshToken = !!raw.refresh_token;
    info.hasAccessToken = !!raw.access_token;
    if (typeof raw.expiry === 'number') info.accessExpiresInSec = raw.expiry - Math.floor(Date.now() / 1000);
  } catch {}
  return info;
}

/** Delete the lunyx-dl session (credentials + cookies). Next runs are
 *  anonymous until the owner signs in again with !ytlogin. */
function clearSession() {
  const p = sessionPaths();
  const removed = [];
  for (const f of [p.credentialsPath, p.cookiesPath]) {
    try {
      fs.unlinkSync(f);
      removed.push(path.basename(f));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return { removed, ...sessionInfo() };
}

/**
 * Clear the stored access token (keeping the refresh token) so lunyx-dl's
 * next run mints a FRESH access token via the refresh-token grant instead
 * of presenting the stale one its file-expiry check keeps reusing — the
 * usual cause of OAuthLogin "badauth". Returns true when a token was
 * actually cleared (false = nothing stale to clear, retry pointless).
 * The file is replaced atomically; no other credential fields change.
 */
function forceFreshAccessToken() {
  const p = sessionPaths();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(p.credentialsPath, 'utf8'));
  } catch {
    return false;
  }
  if (!raw.refresh_token) return false;
  if (!raw.access_token && !raw.expiry) return false; // already fresh
  raw.access_token = '';
  raw.expiry = 0;
  const tmp = p.credentialsPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p.credentialsPath);
  return true;
}

/**
 * Run a download attempt; on badauth (Google rejected the stored access
 * token at the session bridge) clear that token and retry ONCE with a
 * freshly-minted one. If the bridge is IP-blocked the retry fails with
 * badauth again and the error propagates to the auth-specific guidance.
 */
async function withAuthRetry(fn, label = 'download') {
  let err;
  try {
    return await fn();
  } catch (e) {
    err = e;
  }
  // Stage 1: stale access token -> clear it (forces a refresh-token
  // exchange for a fresh one) and retry once.
  if (err && err.badauth && forceFreshAccessToken()) {
    logger.warn?.(
      `[lunyx] ${label}: badauth — cleared the stale access token to force a refresh-token exchange; retrying once`
    );
    try {
      return await fn();
    } catch (e2) {
      err = e2;
    }
  }
  // Stage 2: session missing/rejected (bot-check, expired cookies,
  // still-badauth) -> pull fresh cookies from the configured gist links
  // and retry once with the new signed-in session.
  if (err && (err.badauth || err.needsLogin) && cookiesUrls().length) {
    const refreshed = await refreshCookiesFromUrls().catch(() => null);
    if (refreshed?.ok) {
      logger.warn?.(`[lunyx] ${label}: refreshed cookies from ${refreshed.sources} link(s); retrying`);
      return fn();
    }
  }
  throw err;
}

/**
 * Import a Netscape-format cookies.txt (browser export of a logged-in
 * youtube.com session) into lunyx-dl's cookies path. When cookies.txt
 * exists, lunyx-dl loads it, considers itself logged in, and never runs
 * the OAuthLogin bridge — the reliable bypass when Google rejects
 * session minting from a server IP. Validates structure before writing;
 * returns { ok, count?, path? } and never throws on bad input.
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

/* ------------------------------------------------------------------ */
/* Cookie links (YT_COOKIES_URLS): gist-hosted cookies.txt files the   */
/* owner maintains. The bot downloads + merges them into lunyx-dl's   */
/* cookies.txt — at boot, every 6h, on !ytcookies, and automatically  */
/* when a download fails sign-in checks. Merging de-duplicates by     */
/* (domain, path, name) with later links winning, so several          */
/* accounts/exports can be combined; dead links are skipped, not      */
/* fatal, as long as one good source remains.                         */
/* ------------------------------------------------------------------ */

const COOKIES_REFRESH_MS = 6 * 60 * 60 * 1000;
let _cookiesLastRefreshAt = 0;
let _cookiesLastUrlsKey = '';
let _cookiesTimer = null;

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
    _cookiesLastRefreshAt = 0; // config changed -> throttle reset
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
      logger.warn?.(`[lunyx] cookie link fetch failed (${url}): ${e.message}`);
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
  logger.info?.(`[lunyx] cookies refreshed from ${texts.length} link(s): ${res.count} youtube cookies (${failed.length} failed)`);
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

module.exports = {
  setLogger,
  errorTail,
  sessionPaths,
  sessionInfo,
  clearSession,
  forceFreshAccessToken,
  withAuthRetry,
  importCookies,
  cookiesUrls,
  mergeCookiesTexts,
  refreshCookiesFromUrls,
  startCookiesAutoRefresh,
  parseLoginCode,
  startLogin,
  loginState,
  stopLogin,
  LOGIN_TIMEOUT_MS,
  lunyxBinPath,
  binExists,
  isYouTubeUrl,
  extractVideoId,
  isPlaylistUrl,
  youtubeWatchUrl,
  thumbnailFor,
  parseSearchTable,
  parseSavedPaths,
  parseProgress,
  extractJson,
  LunyxError,
  runLunyx,
  version,
  search,
  getInfo,
  downloadAudio,
  downloadVideo,
  downloadPlaylistAudio,
  downloadForSend,
  findCached,
  doctor,
  VIDEO_ID_RE,
};
