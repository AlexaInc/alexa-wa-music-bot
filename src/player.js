'use strict';
/**
 * Player — the WhatsApp port of AlexaxMusic's pytgcalls player
 * (alexa/core/calls.py) on top of baileys-mod's call media session.
 *
 * Playback engine: baileys-mod's NTGCalls-style session queue
 * (session.append/pause/resume/seek/skip — pause & seek only exist in queue
 * mode, see music-bot notes in CALLS.md). We keep a *metadata mirror* of the
 * queue (Track objects with titles/durations/requesters) synced to the
 * native queue via its `trackStart`/`queueUpdate` events:
 *
 *   enqueue:  mirrorQueue.push(track); session.append(nativeTrack(track))
 *             -> if idle, trackStart fires synchronously and shifts the
 *                mirror, so track becomes `current`; else it stays upcoming.
 *   trackEnd: sync handlers prefetch the next track (AlexaxMusic behaviour).
 *
 * Queue surgery the native API lacks (remove/shuffle/force-play) is done by
 * rebuild: clearQueue() + re-append the metadata list (see _rebuildUpcoming).
 *
 * Calls:
 *  - group: sock.getCallInfo(jid) -> sock.joinCall(jid, null)  [silence first,
 *           then append() tracks — never streamAudio(), it exits queue mode]
 *  - 1:1 out: sock.offerCall(peer) + sock.connectCall(id, peer, null), then
 *           append() only after the peer's <accept> call event. (dialCall()
 *           is avoided on purpose: its internal accept handler calls
 *           streamAudio()/streamVideo(), which exits queue mode and would
 *           break pause/seek.)
 *  - 1:1 in: preaccept -> accept -> connectCall(null) -> append queued tracks.
 */
const sources = require('./sources');
const { config } = require('./config');

/**
 * Call-audio quality presets (baileys-mod `audioQuality: { preset }` on
 * append/streamAudio — see its CALLS.md "Audio quality presets"). The
 * library default is speech-optimized; the music* presets force the
 * CELT-escape path, far clearer for songs. Descriptions mirror the
 * library docs; validation also accepts any preset the installed
 * library itself exports (future-proof if it grows new tiers).
 */
const AUDIO_PRESETS = {
  speech: 'SILK-WB 16 kHz mono 16k — voice (library default)',
  'speech-hd': 'SILK-WB 16 kHz mono 32k — voice, cleaner',
  music: 'CELT-WB 16 kHz mono 24k — songs, minimal bandwidth',
  'music-plus': 'CELT-WB 16 kHz mono 32k — songs',
  'music-stereo': 'CELT-FB 48 kHz stereo 64k — songs, stereo on a budget',
  'music-hd': 'CELT-FB 48 kHz mono 64k — songs, clear (live-verified)',
  'music-hd-96': 'CELT-FB 48 kHz mono 96k — top mono tier',
  'music-max': 'CELT-FB 48 kHz stereo 96k — songs, stereo',
  'music-max-128': 'CELT-FB 48 kHz stereo 128k — experimental top tier',
};

function knownAudioPresets() {
  const names = new Set(Object.keys(AUDIO_PRESETS));
  try {
    const lib = require('@alexainc/baileys-mod');
    if (lib && lib.AUDIO_QUALITY_PRESETS) {
      for (const k of Object.keys(lib.AUDIO_QUALITY_PRESETS)) names.add(k);
    }
  } catch {}
  return [...names];
}

function isKnownAudioPreset(name) {
  return typeof name === 'string' && name.length > 0 && knownAudioPresets().includes(name);
}

function pseudoTrack(native) {
  return sources.makeTrack({
    title: (native && (native.title || native.audio || native.video)) || 'Unknown',
    filePath: native?.audio || null,
    streamSource: native?.audio || native?.video || null,
    video: !!native?.video,
  });
}

class Player {
  constructor(manager, key, { mode, chatJid, peerJid = null, announceJid = null }) {
    this.manager = manager;
    this.sock = manager.sock;
    this.key = key;
    this.mode = mode; // 'group' | 'dm'
    this.chatJid = chatJid; // group JID, or peer JID for DMs
    this.peerJid = peerJid || (mode === 'dm' ? chatJid : null);
    this.announceJid = announceJid || chatJid;
    this.session = null;
    this.callId = null;
    this.callFrom = null;
    this.accepted = mode === 'group';
    this.current = null; // Track | null (metadata mirror)
    this.queue = []; // upcoming Tracks (mirror; excludes current)
    this.createdAt = Date.now();
    this._wiredSession = null;
    this._idleTimer = null;
    this.nowPlayingKey = null; // { remoteJid, id } of editable now-playing msg
  }

  get hasSession() {
    return !!this.session && !this.session.closed;
  }
  get paused() {
    try {
      return !!this.session?.getQueue?.().paused;
    } catch {
      return false;
    }
  }
  positionSec() {
    try {
      return this.session?.getQueue?.().current?.positionSec || 0;
    } catch {
      return 0;
    }
  }
  snapshot() {
    let native = null;
    try {
      native = this.session?.getQueue?.() || null;
    } catch {}
    return {
      paused: !!native?.paused,
      current: this.current,
      upcoming: [...this.queue],
      positionSec: native?.current?.positionSec || 0,
    };
  }
  get totalQueued() {
    return (this.current ? 1 : 0) + this.queue.length;
  }

  nativeTrack(track) {
    const src = sources.trackSource(track);
    const nt = { audio: src, title: track.title };
    // Current call-audio preset (owner-set via !quality, else env/default).
    // Resolved at append time, so a preset change applies from the next
    // queued track; an invalid value omits the field (library default).
    const preset = this.manager.currentAudioPreset();
    if (preset) nt.audioQuality = { preset };
    if (track.video) {
      nt.video = src;
      if (track.videoPreset) nt.videoQuality = { preset: track.videoPreset };
    }
    return nt;
  }

  attach(session, callId, callFrom) {
    if (!session) throw new Error('no media session');
    this.session = session;
    this.callId = callId || session.callId;
    this.callFrom = callFrom || this.callFrom;
    if (this._wiredSession === session) return;
    this._wiredSession = session;
    const log = this.manager.logger;
    session.on('connected', (pair) => log.info?.(`[player:${this.key}] media connected ${pair?.ip}:${pair?.port}`));
    session.on('trackStart', (info) => {
      const next = this.queue.shift() || pseudoTrack(info?.track);
      this.current = next;
      this._clearIdleTimer();
      // Prefetch the following track while this one plays (AlexaxMusic does
      // the same when <30s remain).
      sources.prepare(this.queue[0]);
      this.manager.hooks.onNowPlaying?.(this, next);
    });
    session.on('queueUpdate', (snap) => {
      if (snap && !snap.current) {
        this.current = null;
        this._scheduleIdleEnd();
      }
    });
    session.on('trackEnd', (info) => {
      if (info?.kind === 'audio') sources.prepare(this.queue[0]);
    });
    session.on('closed', () => {
      if (this._wiredSession !== session) return;
      log.info?.(`[player:${this.key}] session closed`);
      // DM call that ended BEFORE the peer accepted (rejected/timeout while
      // ringing): keep the held queue so the next !play/!callme re-dials and
      // streams it — losing queued songs on a rejected auto-dial would be a
      // nasty surprise. Group sessions and accepted-call endings clean up
      // exactly like before.
      const heldTracks =
        this.mode === 'dm' && !this.accepted
          ? [...(this.current ? [this.current] : []), ...this.queue]
          : [];
      this.session = null;
      this._wiredSession = null;
      this.current = null;
      this.queue = heldTracks;
      this.callId = null;
      this.accepted = false;
      this._clearIdleTimer();
      if (heldTracks.length) {
        log.info?.(`[player:${this.key}] call ended before accept — keeping ${heldTracks.length} queued track(s) for redial`);
        return;
      }
      this.manager.remove(this.key);
      this.manager.hooks.onPlayerClosed?.(this);
    });
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }
  _scheduleIdleEnd() {
    this._clearIdleTimer();
    const idleSec = config.autoEndIdleSec;
    if (!idleSec || !this.hasSession || this.current || this.queue.length) return;
    this._idleTimer = setTimeout(() => {
      if (this.hasSession && !this.current && !this.queue.length) {
        this.manager.hooks.onIdleEnd?.(this);
      }
    }, idleSec * 1000);
    this._idleTimer.unref?.();
  }

  /** Append every queued (pre-downloaded) track to the native session. */
  async flushQueueToSession() {
    if (!this.hasSession) return;
    const pending = [...this.queue];
    this.queue = [];
    for (const track of pending) {
      await sources.ensurePlayable(track);
      this.queue.push(track);
      this.session.append(this.nativeTrack(track)); // may synchronously shift to current
    }
  }

  _rebuildUpcoming(tracks) {
    if (!this.hasSession) throw new Error('no session');
    this.session.clearQueue();
    this.queue = [];
    for (const t of tracks) {
      this.queue.push(t);
      this.session.append(this.nativeTrack(t));
    }
  }

  /**
   * Enqueue a track. Downloads it first (progress via onProgress), then
   * appends to the native queue. With no live session (DM queue before a
   * call / outgoing call still ringing) the track is held in the mirror
   * queue and flushed on accept.
   * Returns the 1-based queue position (1 = playing now / next).
   * force=true: play this next, immediately (rebuild + skip).
   */
  async enqueue(track, { force = false, onProgress = null } = {}) {
    await sources.ensurePlayable(track, onProgress);
    if (!this.hasSession || (this.mode === 'dm' && !this.accepted)) {
      // Held queue (DM before a call / still ringing): force = play first.
      if (force) this.queue.unshift(track);
      else this.queue.push(track);
      return this.queue.indexOf(track) + 1 + (this.current ? 1 : 0);
    }
    if (force && (this.current || this.queue.length)) {
      const upcoming = [track, ...this.queue];
      this._rebuildUpcoming(upcoming);
      this.session.skip(); // trackStart handler shifts forced track to current
      return 1;
    }
    const wasIdle = !this.current && !this.queue.length;
    this.queue.push(track);
    this.session.append(this.nativeTrack(track));
    // position: if append started it immediately, it's current (position 1)
    return wasIdle ? 1 : this.totalQueued;
  }

  /** Enqueue many already-resolved tracks (playlist). Prepares each; the
   *  first may take a while — onProgress(done,total,item) reports progress. */
  async enqueueMany(tracks, { onProgress = null } = {}) {
    let firstPos = null;
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const pos = await this.enqueue(t);
      if (firstPos === null) firstPos = pos;
      onProgress?.(i + 1, tracks.length, t);
    }
    return firstPos;
  }

  // ---- transport controls (native queue) ----------------------------------
  pause() {
    return !!this.session?.pause?.();
  }
  resume() {
    return !!this.session?.resume?.();
  }
  skip() {
    if (!this.session) return false;
    const ok = !!this.session.skip?.();
    if (ok && !this.session.getQueue?.().current) this.current = null;
    return ok;
  }
  seekForward(sec) {
    return !!this.session?.seekForward?.(sec);
  }
  seekBack(sec) {
    return !!this.session?.seekBack?.(sec);
  }
  /** Remove upcoming track by 1-based index among upcoming (matches !remove). */
  removeUpcoming(n) {
    if (n < 1 || n > this.queue.length) return null;
    const [removed] = this.queue.splice(n - 1, 1);
    if (this.hasSession) this._rebuildUpcoming([...this.queue]);
    return removed;
  }
  shuffleUpcoming() {
    if (this.queue.length < 2) return 0;
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    if (this.hasSession) this._rebuildUpcoming([...this.queue]);
    return this.queue.length;
  }
  clearUpcoming() {
    const n = this.queue.length;
    this.queue = [];
    try {
      this.session?.clearQueue?.();
    } catch {}
    return n;
  }
}

class PlayerManager {
  constructor(sock, { logger = console, hooks = {}, getAudioPreset = null } = {}) {
    this.sock = sock;
    this.logger = logger;
    this.hooks = hooks;
    // () => owner-set preset (store) — resolution falls back to config.
    this._getAudioPreset = typeof getAudioPreset === 'function' ? getAudioPreset : null;
    this.players = new Map(); // key -> Player (groupJid or `dm:<peerJid>`)
  }

  /** Effective call-audio preset name, or null (library default/env). */
  currentAudioPreset() {
    let p = null;
    try {
      p = this._getAudioPreset ? this._getAudioPreset() : null;
    } catch {}
    p = (p || config.audioPreset || '').toString().trim().toLowerCase();
    return isKnownAudioPreset(p) ? p : null;
  }

  groupKey(jid) {
    return jid;
  }
  dmKey(peerJid) {
    return `dm:${peerJid}`;
  }
  get(key) {
    return this.players.get(key) || null;
  }
  getGroup(jid) {
    return this.players.get(this.groupKey(jid)) || null;
  }
  getDM(peerJid) {
    return this.players.get(this.dmKey(peerJid)) || null;
  }
  getOrCreateGroup(jid) {
    let p = this.getGroup(jid);
    if (!p) {
      p = new Player(this, this.groupKey(jid), { mode: 'group', chatJid: jid });
      this.players.set(p.key, p);
    }
    return p;
  }
  getOrCreateDM(peerJid, announceJid = null) {
    let p = this.getDM(peerJid);
    if (!p) {
      p = new Player(this, this.dmKey(peerJid), { mode: 'dm', chatJid: peerJid, peerJid, announceJid });
      this.players.set(p.key, p);
    } else if (announceJid) {
      p.announceJid = announceJid;
    }
    return p;
  }
  remove(key) {
    this.players.delete(key);
  }
  active() {
    return [...this.players.values()].filter((p) => p.hasSession || p.totalQueued > 0);
  }
  findByCallId(callId) {
    if (!callId) return null;
    for (const p of this.players.values()) if (p.callId === callId) return p;
    return null;
  }

  /** Join the group's ongoing voice chat (pytgcalls join_group_call port). */
  async ensureGroupSession(player) {
    if (player.hasSession) return player.session;
    const noActiveVc = (cause) => {
      const err = new Error('no active voice chat in this group');
      err.code = 'NO_ACTIVE_VC';
      if (cause) err.cause = cause;
      return err;
    };
    let info = await this.sock.getCallInfo(player.chatJid).catch(() => null);
    if (!info?.callId) throw noActiveVc();
    let session;
    try {
      session = await this.sock.joinCall(player.chatJid, null);
    } catch (e) {
      // Passive call cache can point at a call that just ended. Re-check
      // once: no call now => NO_ACTIVE_VC (bot must NOT start playing in a
      // group without a live voice chat); a different live call => retry
      // the join against it; anything else is a real error.
      const fresh = await this.sock.getCallInfo(player.chatJid).catch(() => null);
      if (!fresh?.callId) throw noActiveVc(e);
      if (fresh.callId === info.callId) throw e;
      info = fresh;
      session = await this.sock.joinCall(player.chatJid, null).catch((e2) => {
        throw noActiveVc(e2);
      });
    }
    player.attach(session, session.callId || info.callId, `${session.callId || info.callId}@call`);
    player.accepted = true;
    await player.flushQueueToSession();
    return session;
  }

  /** Place an outgoing 1:1 call (voice or video). Media starts on accept.
   *  Concurrent dials for the same player coalesce onto one offer. */
  async dialDM(player, peerJid, opts = {}) {
    if (player.hasSession) return player.session;
    if (player._dialPromise) return player._dialPromise;
    player._dialPromise = this._dialDMNow(player, peerJid, opts).finally(() => {
      player._dialPromise = null;
    });
    return player._dialPromise;
  }

  async _dialDMNow(player, peerJid, { video = false } = {}) {
    let offer = null;
    try {
      offer = await this.sock.offerCall(peerJid, !!video);
      player.callId = offer.id;
      player.callFrom = peerJid;
      const session = await this.sock.connectCall(offer.id, peerJid, null, {
        isVideo: !!video,
        relayTimeoutMs: 120000,
      });
      player.accepted = false; // before attach: a pre-accept close must keep the held queue
      player.attach(session, offer.id, peerJid);
      return session;
    } catch (e) {
      // Failed dials must not leave a stale callId behind — otherwise the
      // DM auto-dial guard would think a call is still ringing forever.
      if (offer && player.callId === offer.id && !player.hasSession) {
        player.callId = null;
        player.callFrom = null;
      }
      throw e;
    }
  }

  /** Answer an incoming 1:1 call and stream the DM queue into it. */
  async answerIncoming(player, call) {
    const from = call.from;
    const isVideo = !!call.isVideo;
    try {
      await this.sock.preacceptCall(call.id, from, isVideo);
    } catch {}
    await this.sock.acceptCall(call.id, from, { isVideo, deferToMuteV2: false });
    const session = await this.sock.connectCall(call.id, from, null, {
      isVideo,
      relayTimeoutMs: 60000,
    });
    player.attach(session, call.id, from);
    player.accepted = true;
    await player.flushQueueToSession();
    return session;
  }

  /** Peer accepted our outgoing DM call: start streaming the queue. */
  async onCallAccepted(player) {
    if (!player || player.accepted) return;
    player.accepted = true;
    await player.flushQueueToSession();
  }

  /** Stop playback and leave the call (Telegram player.stop port). */
  async hangup(player, { announce = true } = {}) {
    if (!player) return;
    player._clearIdleTimer();
    const { callId, callFrom, session } = player;
    player.queue = [];
    player.current = null;
    try {
      session?.stopQueue?.();
    } catch {}
    this.remove(player.key);
    if (callId) {
      try {
        await this.sock.hangupCall(callId, callFrom);
      } catch (e) {
        this.logger.debug?.(`[player] hangupCall failed: ${e.message}`);
        try {
          this.sock.stopCallMedia?.(callId);
        } catch {}
        try {
          session?.close?.();
        } catch {}
      }
    }
  }
}

module.exports = { Player, PlayerManager, AUDIO_PRESETS, knownAudioPresets, isKnownAudioPreset };
