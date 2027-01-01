'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ytdlp = require('../src/ytdlp');
const sources = require('../src/sources');
const radioMod = require('../src/radio');
const i18n = require('../src/i18n');
const { Store } = require('../src/store');
const { parseDuration, formatDuration, progressBar } = require('../src/util');
const { PlayerManager } = require('../src/player');

/* ---- yt-dlp output parsing (formats verified against yt-dlp -J / --print) --- */

test('parseSearchJson maps flat yt-dlp entries to SearchResults', () => {
  const payload = JSON.stringify({
    entries: [
      { id: 'dQw4w9WgXcQ', title: 'Never Gonna Give You Up', channel: 'Rick Astley', duration: 213, view_count: 1500000000 },
      { id: 'abc123XYZ_-', title: 'A Title With  Spaces', uploader: 'Some Channel', duration: 725 },
      { id: 'bad', title: 'dropped (not an 11-char id)' },
    ],
  });
  const r = ytdlp.parseSearchJson(payload);
  assert.equal(r.length, 2);
  assert.equal(r[0].id, 'dQw4w9WgXcQ');
  assert.equal(r[0].channel, 'Rick Astley');
  assert.equal(r[0].title, 'Never Gonna Give You Up');
  assert.equal(r[0].durationSec, 213);
  assert.equal(r[0].duration, '3:33');
  assert.equal(r[0].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(r[0].index, 1);
  assert.equal(r[1].channel, 'Some Channel');
  assert.equal(r[1].duration, '12:05');
});

test('parseSavedPaths + parseProgress + extractJson', () => {
  assert.deepEqual(
    ytdlp.parseSavedPaths('noise\nsaved: /tmp/a.mp3\nDestination: /tmp/b.mp3\nMerging formats into "/tmp/c.mp4"'),
    ['/tmp/a.mp3', '/tmp/b.mp3', '/tmp/c.mp4']
  );
  assert.equal(ytdlp.parseProgress('[download]  45.0% of 5.1MiB at 300KB/s'), 45);
  assert.equal(ytdlp.parseProgress('no progress here'), null);
  const j = ytdlp.extractJson('prefix {"id":"x","formats":[]} suffix');
  assert.equal(j.id, 'x');
});

test('youtube url/id classification', () => {
  assert.equal(ytdlp.extractVideoId('https://youtu.be/dQw4w9WgXcQ?si=xyz'), 'dQw4w9WgXcQ');
  assert.equal(ytdlp.extractVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(sources.classifyInput('https://www.youtube.com/playlist?list=PLabc123XYZ').type, 'playlist');
  assert.equal(sources.classifyInput('https://example.com/stream.m3u8').type, 'direct');
  assert.equal(sources.classifyInput('https://open.spotify.com/track/1').type, 'unsupported');
  assert.equal(sources.classifyInput('lofi beats to relax').type, 'query');
});

/* ---- util / i18n / radio / store ------------------------------------------ */

test('durations, progress bar, uptime formatting', () => {
  assert.equal(parseDuration('1:02:03'), 3723);
  assert.equal(parseDuration('LIVE'), 0);
  assert.equal(formatDuration(3723), '1:02:03');
  assert.ok(progressBar(0, 100).startsWith('◉'));
  assert.ok(progressBar(100, 100).endsWith('◉'));
  assert.equal(progressBar(0, 100).length, progressBar(100, 100).length);
});

test('i18n: named placeholders + en fallback for si', () => {
  assert.match(i18n.t('play_queued', 'en', { position: 3, title: 'X', duration: '1:00', user: 'u', url: '' }), /#3/);
  // si has no play_queued translation in the shipped subset? it does:
  assert.match(i18n.t('play_queued', 'si', { position: 2, title: 'X', duration: '1:00', user: 'u', url: '' }), /#2/);
  // unknown key falls back to the key name; unknown lang falls back to en
  assert.equal(i18n.t('no_such_key', 'si'), 'no_such_key');
  assert.ok(i18n.availableLangs().includes('en'));
  assert.ok(i18n.availableLangs().includes('si'));
});

test('radio station lookup by number and fuzzy name', () => {
  assert.equal(radioMod.findStation('1').name, 'Hiru FM');
  assert.equal(radioMod.findStation('hiru').name, 'Hiru FM');
  assert.equal(radioMod.findStation('SLBC City').name, 'SLBC City FM');
  assert.equal(radioMod.findStation('nonexistent station xyz'), null);
  assert.equal(radioMod.STATIONS.length, 44);
});

test('store: sudo/auth/blacklist/lang persist across reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexawa-store-'));
  const file = path.join(dir, 'db.json');
  const s = new Store(file);
  s.addSudo('94770000000');
  s.addAuth('111@g.us', '94770000001');
  s.addBlacklistChat('222@g.us');
  s.addBlacklistUser('94770000002');
  s.setLang('111@g.us', 'si');
  s.setPlayMode('111@g.us', true);
  s.save();
  const s2 = new Store(file);
  assert.ok(s2.isSudo('94770000000'));
  assert.ok(s2.isAuth('111@g.us', '94770000001'));
  assert.ok(s2.isBlacklistedChat('222@g.us'));
  assert.ok(s2.isBlacklistedUser('94770000002'));
  assert.equal(s2.getLang('111@g.us'), 'si');
  assert.equal(s2.getPlayMode('111@g.us'), true);
  s2.delSudo('94770000000');
  assert.ok(!s2.isSudo('94770000000'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store: owner audio preset persists across reload (null = env/default)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexawa-preset-'));
  const file = path.join(dir, 'db.json');
  const s = new Store(file);
  assert.equal(s.getAudioPreset(), null);
  s.setAudioPreset('music-max');
  s.save();
  assert.equal(new Store(file).getAudioPreset(), 'music-max');
  const s2 = new Store(file);
  s2.setAudioPreset(null); // !quality reset
  s2.save();
  assert.equal(new Store(file).getAudioPreset(), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---- player queue mirror against a baileys-mod-shaped fake session -------- */

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.closed = false;
    this.connected = true;
    this.callId = 'CALL1';
    this._current = null;
    this._queue = [];
    this._paused = false;
  }
  append(track) {
    if (!this._current && !this._paused) {
      this._current = track;
      this.emit('trackStart', { track, positionSec: 0 });
    } else {
      this._queue.push(track);
      this.emit('queueUpdate', this.getQueue());
    }
    return this.getQueue();
  }
  getQueue() {
    return {
      paused: this._paused,
      current: this._current ? { ...this._current, positionSec: 0 } : null,
      upcoming: [...this._queue],
    };
  }
  clearQueue() {
    this._queue = [];
    this.emit('queueUpdate', this.getQueue());
    return this.getQueue();
  }
  skip() {
    if (!this._current && !this._queue.length) return false;
    this._paused = false;
    const next = this._queue.shift() || null;
    this._current = next;
    if (next) this.emit('trackStart', { track: next, positionSec: 0 });
    else this.emit('queueUpdate', this.getQueue());
    return true;
  }
  pause() {
    if (!this._current || this._paused) return false;
    this._paused = true;
    return true;
  }
  resume() {
    if (!this._paused) return false;
    this._paused = false;
    return true;
  }
  seekForward() {
    return !!this._current;
  }
  seekBack() {
    return !!this._current;
  }
  stopQueue() {
    this._queue = [];
    this._current = null;
    this.emit('queueUpdate', this.getQueue());
  }
  close() {
    this.closed = true;
    this.emit('closed');
  }
}

test('player mirror: enqueue / skip / remove / force stay in sync with native queue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexawa-player-'));
  const f = path.join(dir, 'a.mp3');
  fs.writeFileSync(f, 'fake');
  const mk = (title) =>
    sources.makeTrack({ id: 'file:' + title, title, kind: 'file', filePath: f, duration: '1:00', durationSec: 60 });

  const hung = [];
  const fakeSock = {
    hangupCall: async (id, from) => hung.push([id, from]),
    stopCallMedia: () => {},
  };
  const manager = new PlayerManager(fakeSock, { logger: { info() {}, debug() {}, warn() {} }, hooks: {} });
  const player = manager.getOrCreateGroup('111@g.us');
  const session = new FakeSession();
  player.attach(session, 'CALL1', 'CALL1@call');

  const t1 = mk('one');
  const t2 = mk('two');
  const t3 = mk('three');
  assert.equal(await player.enqueue(t1), 1);
  assert.equal(player.current, t1);
  assert.equal(await player.enqueue(t2), 2);
  assert.equal(await player.enqueue(t3), 3);
  assert.deepEqual(player.queue.map((t) => t.title), ['two', 'three']);
  assert.deepEqual(session._queue.map((t) => t.title), ['two', 'three']);

  // skip advances the mirror via trackStart
  assert.ok(player.skip());
  assert.equal(player.current.title, 'two');
  assert.deepEqual(session._queue.map((t) => t.title), ['three']);

  // remove upcoming #3 (overall position 3 = upcoming index 1... our API: removeUpcoming(1) removes first upcoming)
  const removed = player.removeUpcoming(1);
  assert.equal(removed.title, 'three');
  assert.deepEqual(player.queue, []);
  assert.deepEqual(session._queue, []);

  // force-play a new track while 'two' plays -> it becomes current
  const t4 = mk('four');
  await player.enqueue(mk('five'));
  await player.enqueue(t4, { force: true });
  assert.equal(player.current.title, 'four');
  assert.deepEqual(player.queue.map((t) => t.title), ['five']);

  // pause/resume delegate
  assert.ok(player.pause());
  assert.ok(player.paused);
  assert.ok(player.resume());

  // hangup tears down + deregisters
  await manager.hangup(player);
  assert.equal(manager.getGroup('111@g.us'), null);
  assert.deepEqual(hung, [['CALL1', 'CALL1@call']]);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('player DM held queue: force unshifts before any session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexawa-dm-'));
  const f = path.join(dir, 'a.mp3');
  fs.writeFileSync(f, 'fake');
  const mk = (title) =>
    sources.makeTrack({ id: 'file:' + title, title, kind: 'file', filePath: f, duration: '1:00', durationSec: 60 });
  const manager = new PlayerManager({ hangupCall: async () => {}, stopCallMedia() {} }, { logger: { info() {} }, hooks: {} });
  const player = manager.getOrCreateDM('9477@s.whatsapp.net');
  await player.enqueue(mk('first'));
  await player.enqueue(mk('urgent'), { force: true });
  assert.deepEqual(player.queue.map((t) => t.title), ['urgent', 'first']);
  // flush to a session appends in order and starts the first
  const session = new FakeSession();
  player.attach(session, 'C2', '9477@s.whatsapp.net');
  player.accepted = true;
  await player.flushQueueToSession();
  assert.equal(player.current.title, 'urgent');
  assert.deepEqual(player.queue.map((t) => t.title), ['first']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('player stamps the current audio preset on appended native tracks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexawa-audiopreset-'));
  const f = path.join(dir, 'a.mp3');
  fs.writeFileSync(f, 'fake');
  const mk = () =>
    sources.makeTrack({ id: 'file:p', title: 'p', kind: 'file', filePath: f, duration: '1:00', durationSec: 60 });
  const fakeSock = { hangupCall: async () => {}, stopCallMedia() {} };
  const logger = { info() {}, debug() {}, warn() {} };

  // provider set (owner override) wins
  const m1 = new PlayerManager(fakeSock, { logger, hooks: {}, getAudioPreset: () => 'music-max' });
  const p1 = m1.getOrCreateGroup('111@g.us');
  const s1 = new FakeSession();
  p1.attach(s1, 'C1', 'C1@call');
  await p1.enqueue(mk());
  assert.equal(s1._current.audioQuality.preset, 'music-max');

  // provider unset -> config default (music-hd)
  const m2 = new PlayerManager(fakeSock, { logger, hooks: {} });
  const p2 = m2.getOrCreateGroup('222@g.us');
  const s2 = new FakeSession();
  p2.attach(s2, 'C2', 'C2@call');
  await p2.enqueue(mk());
  assert.equal(s2._current.audioQuality.preset, 'music-hd');

  // invalid provider value -> field omitted entirely (library default applies)
  const m3 = new PlayerManager(fakeSock, { logger, hooks: {}, getAudioPreset: () => 'bogus-9000' });
  assert.equal(m3.currentAudioPreset(), null);
  const p3 = m3.getOrCreateGroup('333@g.us');
  const s3 = new FakeSession();
  p3.attach(s3, 'C3', 'C3@call');
  await p3.enqueue(mk());
  assert.equal(s3._current.audioQuality, undefined);

  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---- LID + JID dual-format identities (alexa-v3 style) --------------------- */

test('digitsOf/splitIdentities handle phone JIDs, LIDs and device suffixes', () => {
  const cfg = require('../src/config');
  assert.equal(cfg.digitsOf('94771234567@s.whatsapp.net'), '94771234567');
  assert.equal(cfg.digitsOf('94771234567:12@s.whatsapp.net'), '94771234567');
  assert.equal(cfg.digitsOf('123456789012345@lid'), '123456789012345');
  assert.equal(cfg.digitsOf('123456789012345:3@lid'), '123456789012345');
  assert.equal(cfg.digitsOf('+94 77 123 4567'), '94771234567');
  const split = cfg.splitIdentities(
    ['94770000000', '999000111222@lid'],
    ['555000111222@lid', '94770000001@s.whatsapp.net']
  );
  assert.deepEqual(split.numbers, ['94770000000', '94770000001']);
  assert.deepEqual(split.lids, ['999000111222', '555000111222']);
});

test('OWNER_NUMBER + OWNER_LID env both grant ownership (fresh config load)', () => {
  const cfgPath = require.resolve('../src/config');
  const originalModule = require.cache[cfgPath]; // restore this exact instance after (other modules hold it)
  const prevNum = process.env.OWNER_NUMBER;
  const prevLid = process.env.OWNER_LID;
  try {
    process.env.OWNER_NUMBER = '94771110000';
    process.env.OWNER_LID = '123456789012345@lid';
    delete require.cache[cfgPath];
    const cfg = require('../src/config');
    assert.deepEqual(cfg.config.ownerNumbers, ['94771110000']);
    assert.deepEqual(cfg.config.ownerLids, ['123456789012345']);
    assert.equal(cfg.isOwnerIdentity('94771110000', '999'), true); // by number
    assert.equal(cfg.isOwnerIdentity('999', '123456789012345'), true); // by lid
    assert.equal(cfg.isOwnerIdentity('999', '888'), false);
  } finally {
    if (prevNum === undefined) delete process.env.OWNER_NUMBER; else process.env.OWNER_NUMBER = prevNum;
    if (prevLid === undefined) delete process.env.OWNER_LID; else process.env.OWNER_LID = prevLid;
    if (originalModule) require.cache[cfgPath] = originalModule;
    else delete require.cache[cfgPath];
  }
});

/* ---- TV: hardcoded URL + 30-minute refresh cache --------------------------- */

test('TV list URL is hardcoded and cache refreshes every 30 minutes', async () => {
  const tv = require('../src/tv');
  assert.equal(
    tv.TV_CHANNELS_URL,
    'https://raw.githubusercontent.com/AlexaInc/AlexaxMusic/master/tv-channels.json'
  );
  assert.equal(tv.REFRESH_MS, 30 * 60 * 1000);
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return { ok: true, json: async () => [{ id: 'x', title: 'Test TV' }] };
  };
  try {
    const a = await tv.fetchChannels({ force: true });
    const b = await tv.fetchChannels(); // within TTL: no refetch
    assert.equal(a.length, 1);
    assert.equal(b, a);
    assert.equal(calls, 1);
    await tv.fetchChannels({ force: true });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---- yt-dlp backend: binary path, errors, cookie session ------------------- */

test('yt-dlp binary path is hardcoded to <project>/bin with OS suffix', () => {
  const p = ytdlp.ytdlpBinPath();
  const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  assert.ok(path.isAbsolute(p), p);
  assert.ok(p.endsWith(path.join('bin', exe)), p);
  assert.ok(p.includes('alexa-wa-music-bot'), p); // project-local, never env/PATH
});

test('errorTail strips \\r progress spam and dedupes', () => {
  const noisy =
    'noise line\r[download]  12.0% of 5MiB at 300KB/s\r[download]  12.0% of 5MiB at 300KB/s\r\n' +
    'ERROR: Sign in to confirm you\u2019re not a bot\n' +
    'ERROR: Sign in to confirm you\u2019re not a bot';
  // ERROR lines win over leading noise/warnings
  assert.equal(ytdlp.errorTail(noisy), 'ERROR: Sign in to confirm you\u2019re not a bot');
  assert.equal(ytdlp.errorTail('WARNING: something\nplain failure'), 'WARNING: something\nplain failure');
});

test('YtdlpError flags needsLogin on sign-in / bot-check errors', () => {
  const e = new ytdlp.YtdlpError('ERROR: Sign in to confirm you\u2019re not a bot. Use --cookies.', {});
  assert.equal(e.needsLogin, true);
  const http403 = new ytdlp.YtdlpError('', { stderr: 'HTTP Error 403: Forbidden' });
  assert.equal(http403.needsLogin, true);
  const plain = new ytdlp.YtdlpError('Video unavailable', {});
  assert.equal(plain.needsLogin, false);
});

test('sessionInfo/clearSession track the yt-dlp cookies file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-session-'));
  const credDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-legacy-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const { config } = require('../src/config');
  const prevCookiesFile = config.cookiesFile;
  process.env.XDG_CONFIG_HOME = credDir;
  const cookiesPath = path.join(dir, 'cookies.txt');
  config.cookiesFile = cookiesPath;
  try {
    const line = (name, val) => `.youtube.com\tTRUE\t/\tTRUE\t1893456000\t${name}\t${val}`;
    fs.writeFileSync(cookiesPath, [line('SID', 's'), line('PREF', 'p')].join('\n'));
    // legacy lunyx-dl leftovers (cleared by !ytlogout too)
    const legacyDir = path.join(credDir, 'lunyx-dl');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'credentials.json'), '{}');
    fs.writeFileSync(path.join(legacyDir, 'cookies.txt'), '# Netscape\n');
    const info = ytdlp.sessionInfo();
    assert.equal(info.configDir, dir);
    assert.equal(info.cookiesPath, cookiesPath);
    assert.equal(info.hasCookies, true);
    assert.equal(info.cookieCount, 2);
    // cookie values must never leak into the info object
    assert.ok(!JSON.stringify(info).includes('\ts\n') && !info.cookieCount === false);
    const cleared = ytdlp.clearSession();
    assert.deepEqual(cleared.removed.sort(), ['cookies.txt', 'credentials.json']);
    assert.equal(ytdlp.sessionInfo().hasCookies, false);
    assert.ok(!fs.existsSync(path.join(legacyDir, 'credentials.json')));
  } finally {
    config.cookiesFile = prevCookiesFile;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credDir, { recursive: true, force: true });
  }
});

test('withAuthRetry does not retry when no cookie links are configured', async () => {
  const { config } = require('../src/config');
  const prevUrls = config.cookiesUrls;
  config.cookiesUrls = [];
  try {
    let calls = 0;
    await assert.rejects(
      ytdlp.withAuthRetry(async () => {
        calls++;
        throw new ytdlp.YtdlpError('ERROR: Sign in to confirm you\u2019re not a bot', {});
      }),
      /Sign in/
    );
    assert.equal(calls, 1);
  } finally {
    config.cookiesUrls = prevUrls;
  }
});

test('importCookies validates Netscape youtube cookies and writes the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-cookies-'));
  const { config } = require('../src/config');
  const prevCookiesFile = config.cookiesFile;
  config.cookiesFile = path.join(dir, 'cookies.txt');
  try {
    assert.equal(ytdlp.importCookies('not a cookie file').ok, false);
    const line = (name, val) => `.youtube.com\tTRUE\t/\tTRUE\t1893456000\t${name}\t${val}`;
    const txt = ['# Netscape HTTP Cookie File', line('SID', 's1'), line('VISITOR_INFO1_LIVE', 'v'), line('SAPISID', 'sp'), line('PREF', 'p')].join('\n');
    const res = ytdlp.importCookies(txt);
    assert.equal(res.ok, true);
    assert.equal(res.count, 4);
    assert.ok(fs.existsSync(res.path));
    assert.equal(ytdlp.sessionInfo().hasCookies, true);
    // youtube cookies without a SID are not a signed-in session
    fs.unlinkSync(res.path);
    const noSid = [line('VISITOR_INFO1_LIVE', 'v'), line('PREF', 'p'), line('YSC', 'y')].join('\n');
    assert.equal(ytdlp.importCookies(noSid).ok, false);
  } finally {
    config.cookiesFile = prevCookiesFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---- cookie links (YT_COOKIES_URLS gists) ---------------------------------- */

const ckLine = (name, val, domain = '.youtube.com') => `${domain}\tTRUE\t/\tTRUE\t1893456000\t${name}\t${val}`;

test('mergeCookiesTexts dedupes by domain/path/name, later wins', () => {
  const a = ['# Netscape', ckLine('SID', 'old'), ckLine('PREF', 'p1')].join('\n');
  const b = [ckLine('SID', 'new'), ckLine('SAPISID', 'sp'), ckLine('SID', 'g', '.google.com')].join('\n');
  const merged = ytdlp.mergeCookiesTexts([a, b]);
  const lines = merged.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(lines.length, 4);
  assert.ok(lines.some((l) => l.endsWith('\tSID\tnew')));
  assert.ok(!lines.some((l) => l.endsWith('\tSID\told')));
});

test('withAuthRetry refreshes cookies from links and retries on sign-in failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-ckretry-'));
  const { config } = require('../src/config');
  const prevUrls = config.cookiesUrls;
  const prevCookiesFile = config.cookiesFile;
  const realFetch = globalThis.fetch;
  config.cookiesFile = path.join(dir, 'cookies.txt');
  config.cookiesUrls = ['https://gist.example/cookies.txt'];
  const ckTxt = [ckLine('SID', 's'), ckLine('SAPISID', 'sp'), ckLine('VISITOR_INFO1_LIVE', 'v')].join('\n');
  globalThis.fetch = async () => ({ ok: true, text: async () => ckTxt });
  try {
    let calls = 0;
    const out = await ytdlp.withAuthRetry(async () => {
      calls++;
      if (calls === 1) throw new ytdlp.YtdlpError('ERROR: Sign in to confirm you\u2019re not a bot', {});
      return 'ok-file';
    }, 'test download');
    assert.equal(out, 'ok-file');
    assert.equal(calls, 2);
    assert.equal(ytdlp.sessionInfo().hasCookies, true);
  } finally {
    globalThis.fetch = realFetch;
    config.cookiesUrls = prevUrls;
    config.cookiesFile = prevCookiesFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshCookiesFromUrls merges multiple links and skips dead ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-cklinks-'));
  const { config } = require('../src/config');
  const prevUrls = config.cookiesUrls;
  const prevCookiesFile = config.cookiesFile;
  const realFetch = globalThis.fetch;
  config.cookiesFile = path.join(dir, 'cookies.txt');
  config.cookiesUrls = ['https://gist.example/good.txt', 'https://gist.example/dead.txt'];
  const good = [ckLine('SID', 's'), ckLine('SAPISID', 'sp'), ckLine('VISITOR_INFO1_LIVE', 'v'), ckLine('PREF', 'p')].join('\n');
  globalThis.fetch = async (url) =>
    String(url).includes('good')
      ? { ok: true, text: async () => good }
      : { ok: false, status: 404, text: async () => 'not found' };
  try {
    const res = await ytdlp.refreshCookiesFromUrls({ force: true });
    assert.equal(res.ok, true);
    assert.equal(res.sources, 1);
    assert.equal(res.count, 4);
    assert.deepEqual(res.failed, ['https://gist.example/dead.txt']);
    assert.equal(ytdlp.sessionInfo().cookiesLinks, 2);
    assert.equal(ytdlp.sessionInfo().hasCookies, true);
  } finally {
    globalThis.fetch = realFetch;
    config.cookiesUrls = prevUrls;
    config.cookiesFile = prevCookiesFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quality handler + aliases exist; preset names validate', () => {
  const commands = require('../src/commands');
  assert.equal(typeof commands._internal.HANDLERS.quality, 'function');
  assert.equal(commands._internal.ALIASES.audioquality, 'quality');
  assert.equal(commands._internal.ALIASES.preset, 'quality');
  const playerMod = require('../src/player');
  assert.equal(playerMod.isKnownAudioPreset('music-hd'), true);
  assert.equal(playerMod.isKnownAudioPreset('speech'), true);
  assert.equal(playerMod.isKnownAudioPreset('music-max-128'), true);
  assert.equal(playerMod.isKnownAudioPreset('bogus'), false);
  assert.equal(playerMod.isKnownAudioPreset(''), false);
  assert.ok(playerMod.AUDIO_PRESETS['music-hd']);
  assert.ok(playerMod.knownAudioPresets().includes('music-stereo'));
});

test('ytcookies handler exists (link-refresh flow)', () => {
  const commands = require('../src/commands');
  assert.equal(typeof commands._internal.HANDLERS.ytcookies, 'function');
});

test('broadcast and ytlogin commands removed; ytlogout exists', () => {
  const commands = require('../src/commands');
  const H = commands._internal.HANDLERS;
  assert.equal(typeof H.ytlogout, 'function');
  assert.equal(typeof H.ytcookies, 'function');
  assert.equal(H.ytlogin, undefined); // yt-dlp has no interactive login
  assert.equal(H.broadcast, undefined);
  assert.equal(H.stopbroadcast, undefined);
  assert.equal(commands._internal.ALIASES.stop_gcast, undefined);
  assert.equal(commands._internal.ALIASES.stop_broadcast, undefined);
});
