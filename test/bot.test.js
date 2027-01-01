'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const lunyx = require('../src/lunyx');
const sources = require('../src/sources');
const radioMod = require('../src/radio');
const i18n = require('../src/i18n');
const { Store } = require('../src/store');
const { parseDuration, formatDuration, progressBar } = require('../src/util');
const { PlayerManager } = require('../src/player');

/* ---- lunyx-dl output parsing (formats verified against lunyx-dl source) --- */

test('parseSearchTable parses the %-22s table', () => {
  const out = [
    '   #   ID           LENGTH  CHANNEL                TITLE',
    '   1   dQw4w9WgXcQ  3:33    Rick Astley            Never Gonna Give You Up',
    '  12   abc123XYZ_-  12:05   Some Channel           A Title With  Spaces...',
  ].join('\n');
  const r = lunyx.parseSearchTable(out);
  assert.equal(r.length, 2);
  assert.equal(r[0].id, 'dQw4w9WgXcQ');
  assert.equal(r[0].channel, 'Rick Astley');
  assert.equal(r[0].title, 'Never Gonna Give You Up');
  assert.equal(r[0].durationSec, 213);
  assert.equal(r[1].index, 12);
});

test('parseSavedPaths + parseProgress + extractJson', () => {
  assert.deepEqual(lunyx.parseSavedPaths('noise\nsaved: /tmp/a.mp3\nmore\nsaved: /tmp/b.mp3\n'), [
    '/tmp/a.mp3',
    '/tmp/b.mp3',
  ]);
  assert.equal(lunyx.parseProgress('  45.0%  1.2MB/2.7MB  300KB/s'), 45);
  const j = lunyx.extractJson('prefix {"id":"x","formats":[]} suffix');
  assert.equal(j.id, 'x');
});

test('youtube url/id classification', () => {
  assert.equal(lunyx.extractVideoId('https://youtu.be/dQw4w9WgXcQ?si=xyz'), 'dQw4w9WgXcQ');
  assert.equal(lunyx.extractVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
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

/* ---- lunyx login (!ytlogin backend) + broadcast removal -------------------- */

test('lunyx binary path is hardcoded to <project>/bin with OS suffix', () => {
  const p = lunyx.lunyxBinPath();
  const exe = process.platform === 'win32' ? 'lunyx-dl.exe' : 'lunyx-dl';
  assert.ok(path.isAbsolute(p), p);
  assert.ok(p.endsWith(path.join('bin', exe)), p);
  assert.ok(p.includes('alexa-wa-music-bot'), p); // project-local, never env/PATH
});

test('lunyx login helpers parse the device code', () => {
  assert.equal(lunyx.parseLoginCode('  code: QJT-WVH-CDBM'), 'QJT-WVH-CDBM');
  assert.equal(lunyx.parseLoginCode('Waiting for authorization...'), null);
  assert.equal(lunyx.loginState().running, false);
});

test('errorTail strips \\r progress spam and dedupes', () => {
  const noisy =
    'google session: OAuthLogin HTTP 403: Error=badauth\r' +
    '    0.0%  0B/5.1M  0B/s   \r    0.0%  0B/5.1M  0B/s   \r\n' +
    'download failed: unable to get stream\n' +
    'download failed: unable to get stream';
  assert.equal(
    lunyx.errorTail(noisy),
    'google session: OAuthLogin HTTP 403: Error=badauth\ndownload failed: unable to get stream'
  );
});

test('LunyxError flags badauth (signed-in but session minting rejected)', () => {
  const e = new lunyx.LunyxError('google session: OAuthLogin HTTP 403: Error=badauth', {});
  assert.equal(e.badauth, true);
  assert.equal(e.needsLogin, true);
  const plain = new lunyx.LunyxError('video unavailable', {});
  assert.equal(plain.badauth, false);
  assert.equal(plain.needsLogin, false);
});

test('sessionInfo/clearSession mirror lunyx-dl config dir (XDG override)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunyx-session-'));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const sessDir = path.join(dir, 'lunyx-dl');
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, 'credentials.json'),
      JSON.stringify({
        refresh_token: 'refresh-secret',
        access_token: 'access-secret',
        expiry: Math.floor(Date.now() / 1000) + 3600,
      })
    );
    fs.writeFileSync(path.join(sessDir, 'cookies.txt'), '# Netscape\n');
    const info = lunyx.sessionInfo();
    assert.equal(info.configDir, sessDir);
    assert.equal(info.hasCredentials, true);
    assert.equal(info.hasRefreshToken, true);
    assert.equal(info.hasAccessToken, true);
    assert.ok(info.accessExpiresInSec > 3500 && info.accessExpiresInSec <= 3600);
    assert.equal(info.hasCookies, true);
    // token values must never leak into the info object
    assert.ok(!JSON.stringify(info).includes('secret'));
    const cleared = lunyx.clearSession();
    assert.deepEqual(cleared.removed.sort(), ['cookies.txt', 'credentials.json']);
    assert.equal(lunyx.sessionInfo().hasCredentials, false);
    assert.equal(lunyx.sessionInfo().hasCookies, false);
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('forceFreshAccessToken clears stale access token, keeps refresh token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunyx-fresh-'));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const sessDir = path.join(dir, 'lunyx-dl');
    fs.mkdirSync(sessDir, { recursive: true });
    const credPath = path.join(sessDir, 'credentials.json');
    fs.writeFileSync(credPath, JSON.stringify({ client_id: 'cid', refresh_token: 'refresh-keep', access_token: 'stale', expiry: 9999999999 }));
    assert.equal(lunyx.forceFreshAccessToken(), true);
    const after = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    assert.equal(after.access_token, '');
    assert.equal(after.expiry, 0);
    assert.equal(after.refresh_token, 'refresh-keep');
    assert.equal(after.client_id, 'cid');
    assert.equal(lunyx.forceFreshAccessToken(), false); // already fresh
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('withAuthRetry retries once after clearing a stale token on badauth', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunyx-retry-'));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const sessDir = path.join(dir, 'lunyx-dl');
    fs.mkdirSync(sessDir, { recursive: true });
    const credPath = path.join(sessDir, 'credentials.json');
    fs.writeFileSync(credPath, JSON.stringify({ refresh_token: 'r', access_token: 'stale', expiry: 9999999999 }));
    let calls = 0;
    const out = await lunyx.withAuthRetry(async () => {
      calls++;
      if (calls === 1) throw new lunyx.LunyxError('google session: OAuthLogin HTTP 403: Error=badauth', {});
      return 'ok-file';
    }, 'test download');
    assert.equal(out, 'ok-file');
    assert.equal(calls, 2);
    assert.equal(JSON.parse(fs.readFileSync(credPath, 'utf8')).access_token, '');
    // No credentials left to clear -> badauth propagates without retry
    fs.unlinkSync(credPath);
    let calls2 = 0;
    await assert.rejects(
      lunyx.withAuthRetry(async () => {
        calls2++;
        throw new lunyx.LunyxError('OAuthLogin HTTP 403: Error=badauth', {});
      }),
      /badauth/
    );
    assert.equal(calls2, 1);
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importCookies validates Netscape youtube cookies and writes the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunyx-cookies-'));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    assert.equal(lunyx.importCookies('not a cookie file').ok, false);
    const line = (name, val) => `.youtube.com\tTRUE\t/\tTRUE\t1893456000\t${name}\t${val}`;
    const txt = ['# Netscape HTTP Cookie File', line('SID', 's1'), line('VISITOR_INFO1_LIVE', 'v'), line('SAPISID', 'sp'), line('PREF', 'p')].join('\n');
    const res = lunyx.importCookies(txt);
    assert.equal(res.ok, true);
    assert.equal(res.count, 4);
    assert.ok(fs.existsSync(res.path));
    assert.equal(lunyx.sessionInfo().hasCookies, true);
    // youtube cookies without a SID are not a signed-in session
    fs.unlinkSync(res.path);
    const noSid = [line('VISITOR_INFO1_LIVE', 'v'), line('PREF', 'p'), line('YSC', 'y')].join('\n');
    assert.equal(lunyx.importCookies(noSid).ok, false);
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---- cookie links (YT_COOKIES_URLS gists) ---------------------------------- */

const ckLine = (name, val, domain = '.youtube.com') => `${domain}\tTRUE\t/\tTRUE\t1893456000\t${name}\t${val}`;

test('mergeCookiesTexts dedupes by domain/path/name, later wins', () => {
  const a = ['# Netscape', ckLine('SID', 'old'), ckLine('PREF', 'p1')].join('\n');
  const b = [ckLine('SID', 'new'), ckLine('SAPISID', 'sp'), ckLine('SID', 'g', '.google.com')].join('\n');
  const merged = lunyx.mergeCookiesTexts([a, b]);
  const lines = merged.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(lines.length, 4);
  assert.ok(lines.some((l) => l.endsWith('\tSID\tnew')));
  assert.ok(!lines.some((l) => l.endsWith('\tSID\told')));
});

test('withAuthRetry refreshes cookies from links and retries on sign-in failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunyx-ckretry-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const { config } = require('../src/config');
  const prevUrls = config.cookiesUrls;
  const realFetch = globalThis.fetch;
  process.env.XDG_CONFIG_HOME = dir;
  config.cookiesUrls = ['https://gist.example/cookies.txt'];
  const ckTxt = [ckLine('SID', 's'), ckLine('SAPISID', 'sp'), ckLine('VISITOR_INFO1_LIVE', 'v')].join('\n');
  globalThis.fetch = async () => ({ ok: true, text: async () => ckTxt });
  try {
    let calls = 0;
    const out = await lunyx.withAuthRetry(async () => {
      calls++;
      if (calls === 1) throw new lunyx.LunyxError('sign-in required: bot check', {});
      return 'ok-file';
    }, 'test download');
    assert.equal(out, 'ok-file');
    assert.equal(calls, 2);
    assert.equal(lunyx.sessionInfo().hasCookies, true);
  } finally {
    globalThis.fetch = realFetch;
    config.cookiesUrls = prevUrls;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshCookiesFromUrls merges multiple links and skips dead ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunyx-cklinks-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const { config } = require('../src/config');
  const prevUrls = config.cookiesUrls;
  const realFetch = globalThis.fetch;
  process.env.XDG_CONFIG_HOME = dir;
  config.cookiesUrls = ['https://gist.example/good.txt', 'https://gist.example/dead.txt'];
  const good = [ckLine('SID', 's'), ckLine('SAPISID', 'sp'), ckLine('VISITOR_INFO1_LIVE', 'v'), ckLine('PREF', 'p')].join('\n');
  globalThis.fetch = async (url) =>
    String(url).includes('good')
      ? { ok: true, text: async () => good }
      : { ok: false, status: 404, text: async () => 'not found' };
  try {
    const res = await lunyx.refreshCookiesFromUrls({ force: true });
    assert.equal(res.ok, true);
    assert.equal(res.sources, 1);
    assert.equal(res.count, 4);
    assert.deepEqual(res.failed, ['https://gist.example/dead.txt']);
    assert.equal(lunyx.sessionInfo().cookiesLinks, 2);
    assert.equal(lunyx.sessionInfo().hasCookies, true);
  } finally {
    globalThis.fetch = realFetch;
    config.cookiesUrls = prevUrls;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ytcookies handler exists (link-refresh flow)', () => {
  const commands = require('../src/commands');
  assert.equal(typeof commands._internal.HANDLERS.ytcookies, 'function');
});

test('broadcast command removed; ytlogin handler exists', () => {
  const commands = require('../src/commands');
  const H = commands._internal.HANDLERS;
  assert.equal(typeof H.ytlogin, 'function');
  assert.equal(H.broadcast, undefined);
  assert.equal(H.stopbroadcast, undefined);
  assert.equal(commands._internal.ALIASES.stop_gcast, undefined);
  assert.equal(commands._internal.ALIASES.stop_broadcast, undefined);
});
