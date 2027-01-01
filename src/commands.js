'use strict';
/**
 * Command router — the WhatsApp port of AlexaxMusic's plugins/*.py.
 *
 * Telegram concepts mapped to WhatsApp:
 *   filters.group            -> chatJid endsWith @g.us
 *   m.from_user              -> sender ids from m.key (participant / remoteJidAlt…)
 *   admin_check/can_manage_vc-> groupMetadata admins cache + per-group auth users + sudo
 *   InlineKeyboard callbacks -> text commands (WhatsApp has no callback queries)
 *   message.reply/edit       -> reply / sendMessage({edit: key})
 *   db (Mongo)               -> src/store.js (JSON, same interface)
 *
 * Permissions mirror helpers/_admins.py + _play.checkUB:
 *   owner/sudo  >  group auth users  >  group admins  >  everyone
 *   playmode ON restricts !play to admins/auth/sudo.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { config, toNumberId, isOwnerIdentity, isSudoEnvIdentity } = require('./config');
const i18n = require('./i18n');
const lunyx = require('./lunyx');
const sources = require('./sources');
const radioMod = require('./radio');
const tvMod = require('./tv');
const { formatDuration, uptimeText, truncate, escMd, sleep } = require('./util');

const VIDEO_PRESETS = ['144p', '240p', '360p', '480p', '720p', '1080p'];
const ADMIN_CACHE_TTL_MS = 5 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* message helpers                                                     */
/* ------------------------------------------------------------------ */

function unwrapMessage(message) {
  let msg = message;
  const wrappers = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
  ];
  let changed = true;
  while (changed && msg) {
    changed = false;
    for (const w of wrappers) {
      if (msg[w]?.message) {
        msg = msg[w].message;
        changed = true;
      }
    }
  }
  return msg || {};
}

function extractText(msg) {
  if (!msg) return '';
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.singleSelectReply?.selectedRowId ||
    ''
  );
}

function contextInfoOf(msg) {
  return (
    msg?.extendedTextMessage?.contextInfo ||
    msg?.imageMessage?.contextInfo ||
    msg?.videoMessage?.contextInfo ||
    msg?.documentMessage?.contextInfo ||
    null
  );
}

/** All identity strings a sender carries (phone number preferred key first). */
function senderIds(m) {
  const k = m.key || {};
  const ids = [];
  const add = (v) => {
    if (v && !ids.includes(v)) ids.push(v);
  };
  add(k.participantAlt);
  add(k.remoteJidAlt);
  add(k.participant);
  if (!k.remoteJid?.endsWith('@g.us')) add(k.remoteJid);
  return ids;
}

function senderNumber(m) {
  for (const id of senderIds(m)) {
    const n = toNumberId(id);
    if (n && id.endsWith('@s.whatsapp.net')) return n;
  }
  for (const id of senderIds(m)) {
    const n = toNumberId(id);
    if (n) return n;
  }
  return '';
}

/** Stable store key for a user: phone digits if known, else full JID. */
/**
 * Canonical stored identity key for a user: bare digits in EITHER format
 * (phone-number digits from @s.whatsapp.net, LID digits from @lid).
 * Sudo/auth/blacklist rows are keyed by this, and sender checks test both
 * digit forms, so identities match across WhatsApp's addressing modes.
 */
function userKeyFromJid(jid) {
  if (!jid) return '';
  return toNumberId(jid);
}

function quotedMessageOf(m) {
  const ci = contextInfoOf(unwrapMessage(m.message));
  if (!ci?.quotedMessage) return null;
  return {
    stanzaId: ci.stanzaId,
    participant: ci.participant || m.key.participant || m.key.remoteJid,
    message: unwrapMessage(ci.quotedMessage),
    mentionedJid: ci.mentionedJid || [],
  };
}

function downloadQuotedMedia(runtime, m, quoted) {
  const { downloadMediaMessage } = runtime.baileys;
  const fake = {
    key: {
      remoteJid: m.key.remoteJid,
      id: quoted.stanzaId,
      participant: quoted.participant,
      fromMe: false,
    },
    message: quoted.message,
  };
  return downloadMediaMessage(fake, 'buffer', {});
}

function mediaInfoOf(message) {
  const msg = unwrapMessage(message);
  const audio = msg.audioMessage;
  const video = msg.videoMessage;
  const doc = msg.documentMessage;
  if (audio) return { kind: 'audio', seconds: audio.seconds || 0, mimetype: audio.mimetype || 'audio/ogg', fileName: audio.fileName || '' };
  if (video) return { kind: 'video', seconds: video.seconds || 0, mimetype: video.mimetype || 'video/mp4', fileName: video.fileName || '' };
  if (doc && /^(audio|video)\//.test(doc.mimetype || '')) {
    return { kind: doc.mimetype.startsWith('video') ? 'video' : 'audio', seconds: doc.seconds || 0, mimetype: doc.mimetype, fileName: doc.fileName || '' };
  }
  return null;
}

function extForMime(mimetype) {
  const map = {
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/webm': 'webm',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
  };
  return map[mimetype] || 'bin';
}

/* ------------------------------------------------------------------ */
/* now-playing announcements (hooks used by index.js)                  */
/* ------------------------------------------------------------------ */

async function announceNowPlaying(runtime, player, track) {
  const t = (k, v) => i18n.t(k, runtime.store.getLang(player.announceJid), v);
  const text = t('now_playing', {
    title: truncate(track.title, 120),
    duration: track.duration || (track.durationSec ? formatDuration(track.durationSec) : t('queue_paused') === 'Paused' ? 'Live' : 'Live'),
    user: track.requestedByName || track.requestedBy || '',
    url: track.url || '',
  });
  try {
    let sent;
    if (track.thumbnail && /^https?:\/\//.test(track.thumbnail)) {
      sent = await runtime.sock.sendMessage(player.announceJid, { image: { url: track.thumbnail }, caption: text });
    } else {
      sent = await runtime.sock.sendMessage(player.announceJid, { text });
    }
    if (sent?.key) player.nowPlayingKey = { remoteJid: sent.key.remoteJid, id: sent.key.id, participant: sent.key.participant };
  } catch (e) {
    runtime.logger.debug?.(`[commands] announce failed: ${e.message}`);
  }
}

async function editNowPlaying(runtime, player, text) {
  if (!player.nowPlayingKey) return;
  try {
    await runtime.sock.sendMessage(player.announceJid, { text, edit: player.nowPlayingKey });
  } catch {
    try {
      await runtime.sock.sendMessage(player.announceJid, { caption: text, edit: player.nowPlayingKey });
    } catch {}
  }
}

async function playLog(runtime, chatJid, track) {
  if (!config.loggerChatJid || !runtime.store.getLoggerEnabled()) return;
  try {
    await runtime.sock.sendMessage(
      config.loggerChatJid,
      {
        text:
          `*${config.botName} — play log*\n` +
          `${truncate(track.title, 100)}\n` +
          `Duration: ${track.duration || 'Live'} · Chat: ${chatJid}\n` +
          `Requested by: ${track.requestedByName || track.requestedBy || ''}\n${track.url || ''}`,
      }
    );
  } catch {}
}

/* ------------------------------------------------------------------ */
/* main entry                                                          */
/* ------------------------------------------------------------------ */

async function handleMessage(runtime, m) {
  const { sock, store, players, logger } = runtime;
  if (!m?.message || m.key?.fromMe) return;
  const chatJid = m.key.remoteJid;
  if (!chatJid || chatJid === 'status@broadcast' || chatJid.endsWith('@newsletter')) return;
  const isGroup = chatJid.endsWith('@g.us');
  const msg = unwrapMessage(m.message);
  const rawText = extractText(msg);
  if (!rawText) return;

  const prefix = config.prefixes
    .slice()
    .sort((a, b) => b.length - a.length)
    .find((p) => rawText.startsWith(p));
  if (!prefix) return;

  const body = rawText.slice(prefix.length).trim();
  if (!body) return;
  const [cmdRaw, ...argParts] = body.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const args = argParts.join(' ').trim();
  const argTokens = args ? args.split(/\s+/) : [];

  const lang = store.getLang(chatJid);
  const t = (k, v = {}) => i18n.t(k, lang, v);

  // Sender identity in BOTH WhatsApp addressing formats (alexa-v3 style):
  // participant/remoteJid may be a phone-number JID or a @lid privacy id,
  // with the other form in participantAlt/remoteJidAlt. Resolve the pair
  // (finalJid, finalLid) once and derive every check from both.
  const rawParticipant = isGroup ? m.key.participant : m.key.remoteJid;
  const rawAlt = isGroup ? m.key.participantAlt : m.key.remoteJidAlt;
  const idForms = [rawParticipant, rawAlt].filter(Boolean);
  const finalLid = idForms.find((j) => j.endsWith('@lid')) || null;
  const finalJid =
    idForms.find((j) => j.endsWith('@s.whatsapp.net')) ||
    (finalLid ? null : rawParticipant || null);
  const sPhone = toNumberId(finalJid); // phone-number digits ('' if unknown)
  const sLid = toNumberId(finalLid); // LID digits ('' if unknown)
  const sNumber = sPhone || sLid; // display/compat digits (phone preferred)
  // Every identifier form of the sender: digits in both formats + full JIDs.
  // Store lookups (sudo/auth/blacklist/admin) test all of them, so an
  // identity added by phone number matches a message arriving by LID and
  // vice versa — exactly like alexa-v3's sameIdentity() matching.
  const sKeys = [...new Set([sPhone, sLid, finalJid, finalLid].filter(Boolean))];

  // Owner: env OWNER_NUMBER (phone JIDs) + OWNER_LID (LID ids), falling
  // back to the bot account's own number/LID when env is unset.
  const isOwner =
    isOwnerIdentity(sPhone, sLid) ||
    (!!sPhone && sPhone === runtime.ownerNumber()) ||
    (!!sLid && sLid === runtime.ownerLid?.());
  const isSudo = () =>
    isOwner || sKeys.some((k) => store.isSudo(k)) || isSudoEnvIdentity(sPhone, sLid);

  // record known chats/users (stats), like db.add_chat/add_user
  try {
    store.noteChat(chatJid, isGroup ? 'group' : 'dm', '');
    if (sNumber) store.noteUser(sNumber, m.pushName || '');
  } catch {}

  // blacklist (AlexaxMusic: bl_users + db.blacklisted) — sudoers bypass their own lists
  const cmdAliases = ALIASES[cmd] || cmd;
  const isUnblacklistCmd = cmdAliases === 'blacklist' && /\b(unblacklist|whitelist)\b/i.test(cmdRaw + ' ' + cmd);
  if (!isSudo() && !isUnblacklistCmd) {
    if (store.isBlacklistedChat(chatJid)) return;
    if (sKeys.some((k) => store.isBlacklistedUser(k))) return;
  }

  const quoted = quotedMessageOf(m);
  const reply = (text, opts = {}) => sock.sendMessage(chatJid, { text, ...opts }, { quoted: m });
  const sendStatus = async (text) => {
    const sent = await reply(text);
    let lastEdit = 0;
    let lastText = text;
    return {
      key: sent?.key,
      async edit(newText) {
        if (newText === lastText) return;
        lastText = newText;
        try {
          await sock.sendMessage(chatJid, { text: newText, edit: sent.key });
        } catch {}
      },
      async editThrottled(newText, minMs = 2000) {
        const now = Date.now();
        if (now - lastEdit < minMs) return;
        lastEdit = now;
        await this.edit(newText);
      },
    };
  };

  /* permissions ------------------------------------------------------- */
  async function groupAdminKeys() {
    if (!isGroup) return new Set();
    const hit = runtime.adminCache.get(chatJid);
    if (hit && Date.now() - hit.at < ADMIN_CACHE_TTL_MS) return hit.keys;
    const keys = new Set();
    try {
      const md = await sock.groupMetadata(chatJid);
      // Register EVERY identifier form of each admin (id may be a @lid in
      // lid-addressed groups while phoneNumber carries the JID, or vice
      // versa) — sender checks then match whichever form arrived.
      const addIdentityForms = (ident) => {
        if (!ident) return;
        keys.add(ident);
        const d = userKeyFromJid(ident);
        if (d) keys.add(d);
      };
      for (const p of md.participants || []) {
        if (!p.admin) continue;
        addIdentityForms(p.id);
        addIdentityForms(p.lid);
        addIdentityForms(p.phoneNumber);
      }
      addIdentityForms(md.owner);
      if (md.subject) store.noteChat(chatJid, 'group', md.subject);
    } catch (e) {
      logger.debug?.(`[commands] groupMetadata failed: ${e.message}`);
    }
    runtime.adminCache.set(chatJid, { at: Date.now(), keys });
    return keys;
  }
  async function isGroupAdminFor(keys) {
    if (!isGroup) return false;
    const admins = await groupAdminKeys();
    return (keys || []).some((k) => admins.has(k) || admins.has(toNumberId(k) || k));
  }
  const isAuthUserHere = () => sKeys.some((k) => store.isAuth(chatJid, k));
  async function canManageVC() {
    if (isSudo()) return true;
    if (!isGroup) return true; // DM: the peer controls their own call
    if (isAuthUserHere()) return true;
    return isGroupAdminFor(sKeys);
  }
  async function canPlayHere() {
    if (isSudo() || isAuthUserHere()) return true;
    if (!isGroup) return true;
    if (!store.getPlayMode(chatJid)) return true;
    return isGroupAdminFor(sKeys);
  }

  function extractTargetUser() {
    const ci = contextInfoOf(msg);
    if (quoted?.participant) return { jid: quoted.participant, key: userKeyFromJid(quoted.participant) };
    const mentioned = ci?.mentionedJid || [];
    if (mentioned.length) return { jid: mentioned[0], key: userKeyFromJid(mentioned[0]) };
    // Accept phone numbers, phone JIDs, bare LID digits and @lid JIDs.
    const numTok =
      argTokens.find((a) => /^\+?\d{7,20}(@(s\.whatsapp\.net|lid))?$/.test(a)) ||
      argTokens.find((a) => /@s\.whatsapp\.net$|@lid$/.test(a));
    if (numTok) {
      const n = toNumberId(numTok);
      return { jid: numTok.includes('@') ? numTok : `${n}@s.whatsapp.net`, key: n };
    }
    return null;
  }

  function controlPlayer() {
    if (isGroup) {
      const gp = players.getGroup(chatJid);
      if (gp && (gp.hasSession || gp.totalQueued > 0)) return gp;
      // DM call started from this group: !call/!callme announce here
      const dm = players.active().find((p) => p.mode === 'dm' && p.announceJid === chatJid);
      return gp || dm || null;
    }
    return (
      players.getDM(chatJid) ||
      (sPhone ? players.getDM(`${sPhone}@s.whatsapp.net`) : null) ||
      (sLid ? players.getDM(`${sLid}@lid`) : null) ||
      null
    );
  }

  function playPlayerForNewTracks() {
    if (isGroup) return { player: players.getOrCreateGroup(chatJid), mode: 'group' };
    // Prefer the phone-number JID as the DM player key (dialling/replies
    // work in both formats; phone form is the stable canonical key when
    // WhatsApp gives us both). Announcements still go to chatJid as-is.
    const peerJid = finalJid || chatJid;
    return { player: players.getOrCreateDM(peerJid, chatJid), mode: 'dm' };
  }

  const ctx = {
    runtime, m, msg, chatJid, isGroup, t, lang, reply, sendStatus,
    args, argTokens, quoted, sKeys, senderNumber: sNumber, senderLid: sLid,
    senderJid: finalJid, senderLidJid: finalLid, isOwner, isSudo,
    canManageVC, canPlayHere, groupAdminKeys, isGroupAdminFor, extractTargetUser,
    controlPlayer, playPlayerForNewTracks,
    _cmd: cmd, // raw command as typed (seekback/unauth/vcall/… distinctions)
  };

  try {
    const handler = HANDLERS[cmdAliases];
    if (!handler) return; // unknown !commands stay silent in groups
    await handler(ctx);
  } catch (e) {
    logger.error?.(`[commands] ${cmd} failed: ${e.stack || e.message}`);
    try {
      await reply(`⚠️ ${truncate(e.message || 'error', 300)}`);
    } catch {}
  } finally {
    if (isGroup && store.getCmdDelete(chatJid)) {
      try {
        await sock.sendMessage(chatJid, { delete: m.key });
      } catch {}
    }
  }
}

/* ------------------------------------------------------------------ */
/* shared play pipeline                                                */
/* ------------------------------------------------------------------ */

async function queueFromArg(ctx, player, rawArg, { video = false, force = false, preset = null } = {}) {
  const { t, m, args: _a } = ctx;
  const arg = String(rawArg || '').trim();

  // reply-to-media: stream that WhatsApp file (Telegram tg.download port)
  const media = ctx.quoted ? mediaInfoOf(ctx.quoted.message) : null;
  if (media && ctx.quoted) {
    const buf = await downloadQuotedMedia(ctx.runtime, m, ctx.quoted);
    const dir = config.downloadDir;
    fs.mkdirSync(dir, { recursive: true });
    const fname = `reply_${ctx.quoted.stanzaId || Date.now()}.${extForMime(media.mimetype)}`;
    const fpath = path.join(dir, fname);
    fs.writeFileSync(fpath, buf);
    const track = sources.makeTrack({
      id: 'file:' + fname,
      title: media.fileName || fname,
      url: '',
      kind: 'file',
      video: media.kind === 'video',
      duration: media.seconds ? formatDuration(media.seconds) : 'Live',
      durationSec: media.seconds || 0,
      filePath: fpath,
      requestedBy: ctx.senderNumber,
      requestedByName: m.pushName || ctx.senderNumber,
    });
    if (preset) track.videoPreset = preset;
    const position = await player.enqueue(track, { force });
    return { track, position, playlistCount: 0 };
  }

  const resolved = await sources.resolvePlayInput(arg, {
    video,
    requestedBy: ctx.senderNumber,
    requestedByName: m.pushName || ctx.senderNumber,
  });
  if (!resolved) return null;

  if (resolved.playlist) {
    // duration limits can't be checked (lunyx playlist has no metadata mode);
    // AlexaxMusic enriches from py_yt — we enrich via --info in background.
    const tracks = resolved.playlist;
    if (preset) for (const tr of tracks) tr.videoPreset = preset;
    await player.enqueueMany(tracks);
    return { track: tracks[0], position: 1, playlistCount: tracks.length, tracks };
  }

  const track = resolved.track;
  if (preset) track.videoPreset = preset;
  else if (track.video && !track.videoPreset) {
    track.videoPreset =
      config.maxHeight >= 1080 ? '1080p' : config.maxHeight >= 720 ? '720p' : config.maxHeight >= 480 ? '480p' : '360p';
  }

  if (!track.live && track.durationSec && track.durationSec > config.durationLimitSec) {
    const err = new Error(
      ctx.t('play_duration_limit', {
        duration: track.duration || formatDuration(track.durationSec),
        minutes: Math.round(config.durationLimitSec / 60),
      })
    );
    err.code = 'DURATION_LIMIT';
    err.track = track;
    throw err;
  }
  if (player.totalQueued >= config.queueLimit && !force) {
    const err = new Error(ctx.t('play_queue_full', { limit: config.queueLimit }));
    err.code = 'QUEUE_FULL';
    throw err;
  }

  const position = await player.enqueue(track, { force });
  return { track, position, playlistCount: 0 };
}

/**
 * DM !play with no live call: ring the user (once) so the held queue starts
 * streaming the moment they accept. If a dial is already ringing (earlier
 * !play / !callme), don't place a second offer — tracks keep appending to
 * the held queue either way. Returns true when a call is ringing/starting.
 * Dial failures are only logged: the queue stays held and !callme retries.
 */
/** Human-readable lunyx-dl session state from lunyx.sessionInfo(). */
function lunyxSessionText(si) {
  if (!si.hasCredentials) return 'no sign-in saved — run !ytlogin (owner)';
  const access =
    si.accessExpiresInSec == null
      ? 'no access token'
      : si.accessExpiresInSec > 0
        ? `access token expires in ${Math.round(si.accessExpiresInSec / 60)}m`
        : 'access token EXPIRED (will refresh)';
  return `signed in (refresh token ${si.hasRefreshToken ? 'yes' : 'NO'}, ${access}; web cookies ${si.hasCookies ? 'yes' : 'none — minting failed (badauth?)'})`;
}

function kickDmDial(ctx, player, video) {
  const { players, logger } = ctx.runtime;
  if (player.hasSession) return true;
  if (player._dialPromise || player.callId) return true; // already ringing
  const peerJid = player.peerJid || ctx.chatJid;
  players
    .dialDM(player, peerJid, { video: !!video })
    .then(() => logger.info?.(`[commands] DM auto-dial to ${peerJid} connected (awaiting accept)`))
    .catch((e) => logger.warn?.(`[commands] DM auto-dial to ${peerJid} failed: ${e.message} — queue held, use !callme`));
  return true;
}

async function doPlay(ctx, { video = false, force = false } = {}) {
  const { t, reply, sendStatus, runtime, m, isGroup } = ctx;
  const players = runtime.players;
  let query = ctx.args.trim();
  let preset = null;

  // -f flag (Telegram checkUB: command endsWith force, or "-f" in args)
  const tokens = query ? query.split(/\s+/) : [];
  if (tokens[0] === '-f') {
    force = true;
    tokens.shift();
    query = tokens.join(' ');
  }
  // !vplay <query> 720p — trailing quality preset
  if (video && tokens.length > 1 && VIDEO_PRESETS.includes(tokens[tokens.length - 1].toLowerCase())) {
    preset = tokens.pop().toLowerCase();
    query = tokens.join(' ');
  }

  const hasReplyMedia = ctx.quoted && mediaInfoOf(ctx.quoted.message);
  if (!query && !hasReplyMedia) return reply(t('play_usage'));
  if (!(await ctx.canPlayHere())) return reply(t('play_admin_only'));

  const { player, mode } = ctx.playPlayerForNewTracks();
  if (player.totalQueued >= config.queueLimit && !force) {
    return reply(t('play_queue_full', { limit: config.queueLimit }));
  }

  const status = await sendStatus(t('play_searching'));

  // Group: join first, fail fast (WhatsApp needs a human-started voice chat)
  if (mode === 'group') {
    try {
      await players.ensureGroupSession(player);
    } catch (e) {
      if (e.code === 'NO_ACTIVE_VC') {
        await status.edit(t('no_active_vc'));
        return;
      }
      throw e;
    }
  }

  let result;
  try {
    // progress edits only for single-track downloads (playlist reports via enqueueMany internally)
    result = await queueFromArg(ctx, player, query, { video, force, preset });
  } catch (e) {
    if (e.code === 'UNSUPPORTED') {
      await status.edit(t('play_unsupported'));
      return;
    }
    if (e.code === 'DURATION_LIMIT' || e.code === 'QUEUE_FULL') {
      await status.edit(e.message);
      return;
    }
    if (e instanceof lunyx.LunyxError) {
      // badauth = signed in, but Google rejected minting the web session
      // from the stored token — needs the auth-specific guidance, not the
      // generic "please log in" tip (the owner already logged in!).
      await status.edit(
        t(e.badauth ? 'download_failed_auth' : 'download_failed', {
          error: truncate(e.message, 400),
        })
      );
      ctx.runtime.logger.warn?.(`[play] lunyx failed: ${e.message}`);
      return;
    }
    throw e;
  }
  if (!result) {
    await status.edit(t('play_usage'));
    return;
  }

  const { track, position, playlistCount } = result;
  await playLog(ctx.runtime, ctx.chatJid, track);

  // DM with no live call: ring the user now — the queue (just appended)
  // streams as soon as they accept. Already ringing => tracks just append.
  const dmNoCall = mode === 'dm' && !player.hasSession;
  const dmRinging = dmNoCall && kickDmDial(ctx, player, video);

  if (playlistCount) {
    const titles = (result.tracks || [])
      .slice(0, 10)
      .map((tr, i) => `${i + 1}. ${truncate(tr.title, 60)}`)
      .join('\n');
    await status.edit(
      t('playlist_queued', { count: playlistCount, titles }) +
        (dmNoCall ? '\n' + t(dmRinging ? 'dm_calling_playlist' : 'dm_queued_playlist', { count: playlistCount }) : '')
    );
    return;
  }

  if (dmNoCall) {
    await status.edit(
      t(dmRinging ? 'dm_calling' : 'dm_queued', {
        position,
        title: truncate(track.title, 100),
        duration: track.duration || 'Live',
      })
    );
    return;
  }
  if (position === 1 && player.current === track) {
    // onNowPlaying hook already announced it; make the status line explicit too
    await status.edit(
      t('now_playing', {
        title: truncate(track.title, 100),
        duration: track.duration || 'Live',
        user: track.requestedByName || '',
        url: track.url || '',
      })
    );
    return;
  }
  await status.edit(
    t('play_queued', {
      position,
      title: truncate(track.title, 100),
      duration: track.duration || 'Live',
      user: track.requestedByName || m.pushName || '',
      url: track.url || '',
    })
  );
}

/* ------------------------------------------------------------------ */
/* handlers                                                            */
/* ------------------------------------------------------------------ */

const HANDLERS = {
  async start(ctx) {
    const text = ctx.t(ctx.isGroup ? 'start_gp' : 'start_pm', {
      name: ctx.m.pushName || '',
      bot: config.botName,
    });
    if (config.startImg && !ctx.isGroup) {
      await ctx.runtime.sock.sendMessage(ctx.chatJid, { image: { url: config.startImg }, caption: text }, { quoted: ctx.m });
    } else {
      await ctx.reply(text);
    }
  },

  async help(ctx) {
    await ctx.reply(
      ctx.t('help_menu', {
        bot: config.botName,
        prefix: config.prefixes[0],
        prefix_list: config.prefixes.join(' '),
      })
    );
  },

  async ping(ctx) {
    const t0 = Date.now();
    const status = await ctx.sendStatus(ctx.t('pinging'));
    const latency = Date.now() - t0 + 1;
    const mem = process.memoryUsage();
    const ramPct = Math.round((mem.rss / os.totalmem()) * 100);
    const cpuPct = Math.round((os.loadavg()[0] / Math.max(1, os.cpus().length)) * 100);
    let diskPct = 0;
    try {
      const st = fs.statfsSync('/');
      diskPct = Math.round(((st.blocks - st.bfree) / st.blocks) * 100);
    } catch {}
    const text = ctx.t('ping_pong', {
      latency,
      uptime: uptimeText((Date.now() - ctx.runtime.bootAt) / 1000),
      cpu: cpuPct,
      ram: ramPct,
      disk: diskPct,
      transport: `${ctx.runtime.players.active().filter((p) => p.hasSession).length} active call(s)`,
    });
    if (config.pingImg) {
      try {
        const sent = await ctx.runtime.sock.sendMessage(ctx.chatJid, { image: { url: config.pingImg }, caption: text });
        if (sent?.key) await ctx.runtime.sock.sendMessage(ctx.chatJid, { text: ctx.t('pinging'), edit: status.key }).catch(() => {});
        return;
      } catch {}
    }
    await status.edit(text);
  },

  play: (ctx) => doPlay(ctx, { video: false, force: false }),
  playforce: (ctx) => doPlay(ctx, { video: false, force: true }),
  vplay: (ctx) => doPlay(ctx, { video: config.videoPlay, force: false }),
  vplayforce: (ctx) => doPlay(ctx, { video: config.videoPlay, force: true }),

  async queue(ctx) {
    const player = ctx.controlPlayer();
    if (!player || (!player.current && !player.queue.length && !player.hasSession)) {
      return ctx.reply(ctx.t('not_playing'));
    }
    const t = ctx.t;
    const snap = player.snapshot();
    let text;
    if (player.current) {
      text = t('queue_curr', {
        title: truncate(player.current.title, 80),
        duration: player.current.duration || 'Live',
        user: player.current.requestedByName || player.current.requestedBy || '',
        url: player.current.url || '',
      });
      if (snap.upcoming.length) {
        text += '\n' + snap.upcoming.slice(0, 14).map((tr, i) => t('queue_item', { n: i + 2, title: truncate(tr.title, 60), duration: tr.duration || 'Live' })).join('\n');
      }
    } else {
      text = t('queue_empty') + '\n' + snap.upcoming.map((tr, i) => t('queue_item', { n: i + 1, title: truncate(tr.title, 60), duration: tr.duration || 'Live' })).join('\n');
    }
    if (player.paused) text += `\n(${t('queue_paused')})`;
    const thumb = player.current?.thumbnail;
    if (thumb && /^https?:\/\//.test(thumb)) {
      try {
        await ctx.runtime.sock.sendMessage(ctx.chatJid, { image: { url: thumb }, caption: text }, { quoted: ctx.m });
        return;
      } catch {}
    }
    await ctx.reply(text);
  },

  async pause(ctx) {
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const player = ctx.controlPlayer();
    if (!player?.current || !player.hasSession) return ctx.reply(ctx.t('not_playing'));
    if (player.paused) return ctx.reply(ctx.t('already_paused'));
    if (!player.pause()) return ctx.reply(ctx.t('not_playing'));
    await editNowPlaying(ctx.runtime, player, ctx.t('now_playing_paused', { title: truncate(player.current.title, 100), user: player.current.requestedByName || '' }));
    await ctx.reply(ctx.t('paused_by', { user: ctx.m.pushName || ctx.senderNumber }));
  },

  async resume(ctx) {
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const player = ctx.controlPlayer();
    if (!player?.current || !player.hasSession) return ctx.reply(ctx.t('not_playing'));
    if (!player.paused) return ctx.reply(ctx.t('not_paused'));
    if (!player.resume()) return ctx.reply(ctx.t('not_playing'));
    await editNowPlaying(ctx.runtime, player, ctx.t('now_playing', { title: truncate(player.current.title, 100), duration: player.current.duration || 'Live', user: player.current.requestedByName || '', url: player.current.url || '' }));
    await ctx.reply(ctx.t('resumed_by', { user: ctx.m.pushName || ctx.senderNumber }));
  },

  async skip(ctx) {
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const player = ctx.controlPlayer();
    if (!player?.current || !player.hasSession) return ctx.reply(ctx.t('not_playing'));
    player.skip();
    await ctx.reply(ctx.t('skipped_by', { user: ctx.m.pushName || ctx.senderNumber }));
  },

  async stop(ctx) {
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const player = ctx.controlPlayer();
    if (!player || (!player.hasSession && !player.totalQueued)) return ctx.reply(ctx.t('not_playing'));
    const user = ctx.m.pushName || ctx.senderNumber;
    if (player.hasSession) await ctx.runtime.players.hangup(player);
    else {
      player.queue = [];
      ctx.runtime.players.remove(player.key);
    }
    await ctx.reply(ctx.t('stopped_by', { user }));
  },

  async seek(ctx) {
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const secs = parseInt(ctx.argTokens[0], 10);
    if (!Number.isFinite(secs)) return ctx.reply(ctx.t('play_seek_usage', { cmd: ctx.isGroup ? 'seek' : 'seek' }));
    if (secs < 10) return ctx.reply(ctx.t('play_seek_min'));
    const player = ctx.controlPlayer();
    if (!player?.current || !player.hasSession) return ctx.reply(ctx.t('not_playing'));
    if (player.paused) return ctx.reply(ctx.t('already_paused'));
    if (sources.isLive(player.current)) return ctx.reply(ctx.t('play_live_no_seek'));
    // Telegram /seek = forward by N, /seekback = back by N (plugins/seek.py)
    const isBack = ctx._cmd === 'seekback';
    const ok = isBack ? player.seekBack(secs) : player.seekForward(secs);
    if (!ok) return ctx.reply(ctx.t('not_playing'));
    await ctx.reply(ctx.t('play_seeked', {
      dir: isBack ? ctx.t('backward') : ctx.t('forward'),
      time: formatDuration(player.positionSec()),
      user: ctx.m.pushName || ctx.senderNumber,
    }));
  },

  async remove(ctx) {
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const player = ctx.controlPlayer();
    if (!player) return ctx.reply(ctx.t('not_playing'));
    const n = parseInt(ctx.argTokens[0], 10);
    if (!Number.isFinite(n)) return ctx.reply(ctx.t('remove_usage'));
    if (n === 1) return ctx.reply(ctx.t('remove_usage'));
    const removed = player.removeUpcoming(n - 1);
    if (!removed) return ctx.reply(ctx.t('invalid_number'));
    await ctx.reply(ctx.t('removed_track', { n, title: truncate(removed.title, 80) }));
  },

  async shuffle(ctx) {
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const player = ctx.controlPlayer();
    if (!player || !player.queue.length) return ctx.reply(ctx.t('queue_empty'));
    const count = player.shuffleUpcoming();
    await ctx.reply(ctx.t('shuffle_done', { count }));
  },

  async join(ctx) {
    if (!ctx.isGroup) return ctx.reply(ctx.t('group_only_vc'));
    if (!(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const player = ctx.runtime.players.getOrCreateGroup(ctx.chatJid);
    const status = await ctx.sendStatus(ctx.t('joining_vc'));
    try {
      await ctx.runtime.players.ensureGroupSession(player);
      await status.edit(ctx.t('joining_vc') + '\n✓ ' + ctx.t('now_playing', { title: player.current?.title || '—', duration: player.current?.duration || 'Live', user: '', url: '' }).split('\n')[0]);
    } catch (e) {
      await status.edit(e.code === 'NO_ACTIVE_VC' ? ctx.t('no_active_vc') : `⚠️ ${e.message}`);
    }
  },

  async callme(ctx) {
    if (ctx.isGroup) {
      // call the sender (group member) 1:1; announce in the group
    }
    const peerJid =
      ctx.m.key.participant ||
      ctx.m.key.remoteJidAlt ||
      (ctx.senderNumber ? `${ctx.senderNumber}@s.whatsapp.net` : ctx.chatJid);
    await dialFlow(ctx, peerJid, { video: false });
  },

  async vcallme(ctx) {
    const peerJid =
      ctx.m.key.participant ||
      ctx.m.key.remoteJidAlt ||
      (ctx.senderNumber ? `${ctx.senderNumber}@s.whatsapp.net` : ctx.chatJid);
    await dialFlow(ctx, peerJid, { video: true });
  },

  async call(ctx, _ctx2, video = false) {
    // !call <number> [query] / !vcall <number> [query]
    const numTok =
      ctx.argTokens.find((a) => /^\+?\d{7,20}(@(s\.whatsapp\.net|lid))?$/.test(a)) ||
      ctx.argTokens.find((a) => /@s\.whatsapp\.net$|@lid$/.test(a));
    const mentioned = ctx.extractTargetUser();
    const peerJid = numTok
      ? numTok.includes('@')
        ? numTok
        : `${toNumberId(numTok)}@s.whatsapp.net`
      : mentioned?.jid;
    if (!peerJid) return ctx.reply(ctx.t('callme_usage'));
    const rest = ctx.args.split(/\s+/).filter((a) => a !== numTok).join(' ').trim();
    await dialFlow(ctx, peerJid, { video: ctx._cmd === 'vcall' || ctx._cmd === 'vcallme', query: rest });
  },

  async radio(ctx) {
    const { t, reply } = ctx;
    if (!ctx.args) {
      return reply(t('radio_menu', { stations: radioMod.listText() }));
    }
    const station = radioMod.findStation(ctx.args);
    if (!station) return reply(t('station_not_found', { query: truncate(ctx.args, 40) }));
    const track = sources.makeTrack({
      id: `radio:${station.n}`,
      title: `${station.name} (Live Radio)`,
      url: station.url,
      kind: 'radio',
      live: true,
      streamSource: station.url,
      requestedBy: ctx.senderNumber,
      requestedByName: ctx.m.pushName || ctx.senderNumber,
    });
    await forceTrackIntoPlayer(ctx, track, t('radio_playing', { name: station.name, url: station.url }));
  },

  async s247(ctx) {
    const station = radioMod.STATION_247;
    const track = sources.makeTrack({
      id: 'radio:247',
      title: station.name,
      url: station.url,
      kind: 'radio',
      live: true,
      streamSource: station.url,
      requestedBy: ctx.senderNumber,
      requestedByName: ctx.m.pushName || ctx.senderNumber,
    });
    await forceTrackIntoPlayer(ctx, track, ctx.t('radio_playing', { name: station.name, url: station.url }));
  },

  async tv(ctx) {
    const { t, reply } = ctx;
    if (!(await ctx.canPlayHere())) return reply(t('play_admin_only'));
    const status = await ctx.sendStatus(t('tv_fetching'));
    let channels;
    try {
      channels = await tvMod.fetchChannels();
    } catch (e) {
      await status.edit(t('tv_no_channels'));
      return;
    }
    if (!ctx.args) {
      const list = channels.slice(0, 40).map((c, i) => `${i + 1}. ${truncate(c.title, 60)}`).join('\n');
      await status.edit(t('tv_list', { channels: list, total: channels.length }));
      return;
    }
    const ch = tvMod.findChannel(channels, ctx.args);
    if (!ch?.manifest) {
      await status.edit(t('tv_not_found', { query: truncate(ctx.args, 40) }));
      return;
    }
    const track = sources.makeTrack({
      id: `tv:${ch.id}`,
      title: ch.title,
      url: ch.manifest,
      thumbnail: ch.thumbnail || null,
      kind: 'tv',
      video: true,
      live: true,
      streamSource: ch.manifest,
      requestedBy: ctx.senderNumber,
      requestedByName: ctx.m.pushName || ctx.senderNumber,
    });
    track.channel = ch.category || '';
    track.videoPreset = '480p';
    await forceTrackIntoPlayer(ctx, track, t('tv_playing', { title: ch.title, category: ch.category || '', url: ch.manifest }), status);
  },

  async search(ctx) {
    if (!ctx.args) return ctx.reply(ctx.t('song_usage'));
    const status = await ctx.sendStatus(ctx.t('play_searching'));
    const results = await lunyx.search(ctx.args, config.searchCount).catch(() => []);
    if (!results.length) {
      await status.edit(ctx.t('search_no_results', { query: truncate(ctx.args, 60) }));
      return;
    }
    const lines = results
      .map((r) => ctx.t('search_item', { n: r.index, title: truncate(r.title, 70), duration: r.duration || 'Live', channel: truncate(r.channel, 30) }))
      .join('\n');
    await status.edit(ctx.t('search_header', { query: truncate(ctx.args, 60) }) + '\n' + lines);
  },

  async song(ctx) {
    await sendDownload(ctx, false);
  },
  async video(ctx) {
    await sendDownload(ctx, true);
  },

  async stats(ctx) {
    const { store, players } = ctx.runtime;
    let text = ctx.t('stats_text', {
      bot: config.botName,
      calls: players.active().filter((p) => p.hasSession).length,
      chats: store.getKnownChats().length,
      users: store.getKnownUsers().length,
      sudoers: store.getSudoers().length + config.sudoNumbers.length,
      blacklisted: store.db.blacklistChats.length + store.db.blacklistUsers.length,
      uptime: uptimeText((Date.now() - ctx.runtime.bootAt) / 1000),
    });
    if (ctx.isSudo()) {
      const mem = process.memoryUsage();
      text += `\nRAM: ${(mem.rss / 1048576).toFixed(1)}MB · Node ${process.version} · ${os.platform()} ${os.arch()}`;
      text += `\nlunyx-dl: ${lunyx.lunyxBinPath()}`;
      const si = lunyx.sessionInfo();
      text += `\nlunyx session: ${lunyxSessionText(si)} (${si.configDir})`;
    }
    await ctx.reply(text);
  },

  async activevc(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    const pl = ctx.runtime.players.active();
    if (!pl.length) return ctx.reply(ctx.t('active_vc_empty'));
    const lines = pl
      .map((p, i) => `${i + 1}. ${p.chatJid} — ${truncate(p.current?.title || '(queued)', 50)}`)
      .join('\n');
    await ctx.reply(ctx.t('active_vc_list', { lines }));
  },

  async auth(ctx) {
    if (!ctx.isGroup) return ctx.reply(ctx.t('group_only_vc'));
    if (!(await ctx.isGroupAdminFor(ctx.sKeys)) && !ctx.isSudo()) return ctx.reply(ctx.t('user_no_perms'));
    const target = ctx.extractTargetUser();
    if (!target?.key) return ctx.reply(ctx.t('user_not_found'));
    if (await ctx.isGroupAdminFor([target.key, target.jid])) {
      return ctx.reply(ctx.t('auth_is_admin', { user: target.key }));
    }
    ctx.runtime.store.addAuth(ctx.chatJid, target.key);
    await ctx.reply(ctx.t(ctx._cmd === 'unauth' ? 'auth_removed' : 'auth_added', { user: target.key }));
  },

  async admincache(ctx) {
    if (!ctx.isGroup) return ctx.reply(ctx.t('group_only_vc'));
    const now = Date.now();
    const last = ctx.runtime.cooldowns.get('admincache:' + ctx.senderNumber) || 0;
    if (now - last < 600000) return ctx.reply(ctx.t('admincache_wait'));
    ctx.runtime.cooldowns.set('admincache:' + ctx.senderNumber, now);
    ctx.runtime.adminCache.delete(ctx.chatJid);
    await ctx.groupAdminKeys(); // refetch now
    await ctx.reply(ctx.t('admincache_reloaded'));
  },

  async blacklist(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    const { store } = ctx.runtime;
    const removing = ctx._cmd === 'unblacklist' || ctx._cmd === 'whitelist';
    const cmdName = removing ? 'unblacklist' : 'blacklist';
    const tokens = ctx.argTokens.slice();
    let asUser = tokens.includes('user');
    let asChat = tokens.includes('chat') || tokens.includes('group');
    const rest = tokens.filter((a) => !['user', 'chat', 'group'].includes(a));
    const apply = (isUser, val, label) => {
      if (isUser && !removing) store.addBlacklistUser(val);
      else if (isUser) store.delBlacklistUser(val);
      else if (!removing) store.addBlacklistChat(val);
      else store.delBlacklistChat(val);
      return ctx.reply(ctx.t(removing ? 'blacklist_removed' : 'blacklist_added', { target: label }));
    };
    if (rest.length) {
      const tok = rest[0];
      const looksJid = /@g\.us$/.test(tok) || /@s\.whatsapp\.net$/.test(tok);
      const num = toNumberId(tok);
      if (asUser || (!asChat && !looksJid && num)) {
        const key = looksJid ? userKeyFromJid(tok) : num;
        if (!key) return ctx.reply(ctx.t('invalid_target'));
        const exists = store.isBlacklistedUser(key);
        if (!removing && exists) return ctx.reply(ctx.t('blacklist_already', { target: key }));
        if (removing && !exists) return ctx.reply(ctx.t('blacklist_not', { target: key }));
        return apply(true, key, key);
      }
      const jid = looksJid ? tok : num ? `${num}@g.us` : null;
      if (!jid) return ctx.reply(ctx.t('invalid_target'));
      const exists = store.isBlacklistedChat(jid);
      if (!removing && exists) return ctx.reply(ctx.t('blacklist_already', { target: jid }));
      if (removing && !exists) return ctx.reply(ctx.t('blacklist_not', { target: jid }));
      return apply(false, jid, jid);
    }
    // no target: current chat (AlexaxMusic lists chats by id; WA equivalent)
    if (asUser) {
      const target = ctx.extractTargetUser();
      if (!target?.key) return ctx.reply(ctx.t('user_not_found'));
      return apply(true, target.key, target.key);
    }
    const exists = store.isBlacklistedChat(ctx.chatJid);
    if (!removing && exists) return ctx.reply(ctx.t('blacklist_already', { target: ctx.chatJid }));
    if (removing && !exists) return ctx.reply(ctx.t('blacklist_not', { target: ctx.chatJid }));
    return apply(false, ctx.chatJid, ctx.chatJid);
  },

  async sudo(ctx) {
    if (!ctx.isOwner) return ctx.reply(ctx.t('owner_only'));
    const { store } = ctx.runtime;
    if (ctx._cmd === 'listsudo' || ctx._cmd === 'sudolist') {
      let text = ctx.t('sudo_owner', { owner: ctx.runtime.ownerNumber() || '—' });
      const list = [...new Set([...config.sudoNumbers, ...store.getSudoers()])];
      if (list.length) text += '\n' + ctx.t('sudo_users_header') + '\n' + list.map((n) => `• ${n}`).join('\n');
      return ctx.reply(text);
    }
    const target = ctx.extractTargetUser();
    if (!target?.key) return ctx.reply(ctx.t('user_not_found'));
    const num = toNumberId(target.jid) || target.key;
    const removing = ctx._cmd === 'delsudo' || ctx._cmd === 'rmsudo';
    if (!removing && store.isSudo(num)) return ctx.reply(ctx.t('sudo_already', { user: num }));
    if (removing && !store.isSudo(num)) return ctx.reply(ctx.t('sudo_not', { user: num }));
    if (removing) store.delSudo(num);
    else store.addSudo(num);
    await ctx.reply(ctx.t(removing ? 'sudo_removed' : 'sudo_added', { user: num }));
  },

  /**
   * !ytlogin — owner-only: start the lunyx-dl Google sign-in (device flow)
   * without leaving WhatsApp. The bot replies with the google.com/device
   * URL + code; the owner approves on any browser, and the bot confirms
   * here once lunyx-dl holds a session. (Replaces the removed !broadcast:
   * WhatsApp flags mass-broadcast accounts, so that command is gone.)
   */
  async ytlogin(ctx) {
    if (!ctx.isOwner) return ctx.reply(ctx.t('owner_only'));
    const { sock, logger } = ctx.runtime;
    const current = lunyx.loginState();
    if (current.running) {
      return ctx.reply(
        ctx.t('ytlogin_in_progress', {
          code: current.code || '…',
          url: current.url || 'https://www.google.com/device',
          minutes: Math.max(1, Math.round((Date.now() - current.startedAt) / 60000)),
        })
      );
    }
    const { promise, ready } = lunyx.startLogin();
    promise
      .then(({ ok, state }) => {
        // lunyx-dl exits 0 even when the OAuth→web-session bridge fails
        // ("Google tokens stored (OAuthLogin HTTP 403: Error=badauth)…") —
        // the refresh token is saved but no usable session was minted, so
        // downloads will keep failing with badauth until fixed.
        const bridgeFailed = (state.lines || []).some((l) => l.includes('Google tokens stored'));
        const text = bridgeFailed
          ? ctx.t('ytlogin_bridge_failed')
          : ok
            ? ctx.t('ytlogin_done')
            : ctx.t('ytlogin_failed', { error: truncate(state.error || 'login failed', 300) });
        sock.sendMessage(ctx.chatJid, { text }).catch(() => {});
        logger.info?.(`[ytlogin] flow finished ok=${ok}`);
      })
      .catch(() => {});
    const st = await ready.catch(() => lunyx.loginState());
    if (st.code) {
      return ctx.reply(ctx.t('ytlogin_started', { code: st.code, url: st.url || 'https://www.google.com/device' }));
    }
    if (st.error) {
      return ctx.reply(ctx.t('ytlogin_failed', { error: truncate(st.error, 300) }));
    }
    return ctx.reply(ctx.t('ytlogin_waiting', { url: st.url || 'https://www.google.com/device' }));
  },

  /**
   * !ytlogout — owner-only: delete the lunyx-dl session files
   * (credentials.json + cookies.txt). Use when the stored sign-in is
   * stale/rejected (badauth): clears the poisoned token so the next
   * !ytlogin writes a fresh one, or runs anonymous if preferred.
   */
  async ytlogout(ctx) {
    if (!ctx.isOwner) return ctx.reply(ctx.t('owner_only'));
    let result;
    try {
      result = lunyx.clearSession();
    } catch (e) {
      return ctx.reply(ctx.t('ytlogout_failed', { error: truncate(e.message, 200) }));
    }
    await ctx.reply(
      ctx.t('ytlogout_done', {
        files: result.removed.length ? result.removed.join(', ') : '(none found)',
        dir: result.configDir,
      })
    );
  },

  /**
   * !ytcookies — owner-only: import a browser-exported cookies.txt
   * (Netscape format, logged-in youtube.com session) as lunyx-dl's
   * session. Reply to the file with !ytcookies, or send the file with
   * caption "!ytcookies". With cookies.txt present lunyx-dl is "logged
   * in" and never runs the OAuthLogin bridge — the reliable fix when
   * Google rejects session minting (badauth) from the server IP.
   */
  async ytcookies(ctx) {
    if (!ctx.isOwner) return ctx.reply(ctx.t('owner_only'));
    if (!ctx.runtime.baileys?.downloadMediaMessage) {
      return ctx.reply(ctx.t('ytcookies_failed', { error: 'baileys-mod media download unavailable' }));
    }
    // Source document: replied-to message, or this message itself.
    let quoted = ctx.quoted;
    let docHolder = quoted ? unwrapMessage(quoted.message) : null;
    if (!docHolder) {
      docHolder = unwrapMessage(ctx.msg);
      quoted = {
        stanzaId: ctx.m.key.id,
        participant: ctx.m.key.participant || ctx.chatJid,
        message: docHolder,
      };
    }
    const doc = docHolder?.documentMessage;
    if (!doc) return ctx.reply(ctx.t('ytcookies_usage'));
    let buf;
    try {
      buf = await downloadQuotedMedia(ctx.runtime, ctx.m, quoted);
    } catch (e) {
      return ctx.reply(ctx.t('ytcookies_failed', { error: truncate(e.message, 200) }));
    }
    if (!buf?.length || buf.length > 2_000_000) return ctx.reply(ctx.t('ytcookies_usage'));
    let res;
    try {
      res = lunyx.importCookies(buf.toString('utf8'));
    } catch (e) {
      return ctx.reply(ctx.t('ytcookies_failed', { error: truncate(e.message, 200) }));
    }
    if (!res.ok) return ctx.reply(ctx.t('ytcookies_badfile', { count: res.count }));
    ctx.runtime.logger.info?.(`[ytcookies] imported ${res.count} youtube cookies -> ${res.path}`);
    await ctx.reply(ctx.t('ytcookies_done', { count: res.count, path: res.path }));
  },

  async settings(ctx) {
    const { store } = ctx.runtime;
    await ctx.reply(
      ctx.t('settings_text', {
        group: ctx.isGroup ? ctx.chatJid : 'DM',
        playmode: store.getPlayMode(ctx.chatJid) ? ctx.t('playmode_on') : ctx.t('playmode_off'),
        cmddelete: store.getCmdDelete(ctx.chatJid) ? 'on' : 'off',
        lang: store.getLang(ctx.chatJid),
      })
    );
  },

  async playmode(ctx) {
    if (ctx.isGroup && !(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const v = ctx.args.trim().toLowerCase();
    const on = ['admin', 'on', 'true', '1'].includes(v);
    const off = ['off', 'false', '0', 'everyone', 'all'].includes(v);
    if (!on && !off) return ctx.reply(ctx.t('settings_text', { group: ctx.chatJid, playmode: ctx.runtime.store.getPlayMode(ctx.chatJid) ? 'admin' : 'off', cmddelete: 'off', lang: ctx.lang }));
    ctx.runtime.store.setPlayMode(ctx.chatJid, on);
    await ctx.reply(ctx.t(on ? 'playmode_on' : 'playmode_off'));
  },

  async cmddelete(ctx) {
    if (ctx.isGroup && !(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    const v = ctx.args.trim().toLowerCase();
    const on = ['on', 'true', '1'].includes(v);
    ctx.runtime.store.setCmdDelete(ctx.chatJid, on);
    await ctx.reply(ctx.t(on ? 'cmddelete_on' : 'cmddelete_off'));
  },

  async lang(ctx) {
    const langs = i18n.availableLangs();
    if (!ctx.args) {
      return ctx.reply(ctx.t('lang_choose', { langs: langs.join(', '), current: ctx.lang }));
    }
    const code = ctx.args.trim().toLowerCase();
    if (!langs.includes(code)) return ctx.reply(ctx.t('lang_invalid', { langs: langs.join(', ') }));
    if (code === ctx.lang) return ctx.reply(ctx.t('lang_same', { lang: code }));
    if (ctx.isGroup && !(await ctx.canManageVC())) return ctx.reply(ctx.t('user_no_perms'));
    ctx.runtime.store.setLang(ctx.chatJid, code);
    await ctx.reply(i18n.t('lang_changed', code, { lang: code }));
  },

  async logger(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    const v = ctx.args.trim().toLowerCase();
    if (v !== 'on' && v !== 'off') return ctx.reply(ctx.t('logger_usage', { cmd: 'logger' }));
    ctx.runtime.store.setLoggerEnabled(v === 'on');
    await ctx.reply(ctx.t(v === 'on' ? 'logger_on' : 'logger_off'));
  },

  async logs(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    if (!fs.existsSync(config.logFile)) return ctx.reply(ctx.t('logs_not_found'));
    await ctx.runtime.sock.sendMessage(ctx.chatJid, { document: fs.readFileSync(config.logFile), fileName: 'log.txt', caption: ctx.t('logs_sent', { bot: config.botName }) }, { quoted: ctx.m });
  },

  async restart(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    await ctx.reply(ctx.t('restarting'));
    // AlexaxMusic clears cache/downloads then re-execs. WA session creds live
    // in auth_state (untouched), so a plain exit + supervisor restart is safe.
    try {
      for (const f of fs.readdirSync(config.downloadDir)) {
        try {
          fs.rmSync(path.join(config.downloadDir, f), { recursive: true, force: true });
        } catch {}
      }
    } catch {}
    try {
      fs.writeFileSync(config.logFile, '');
    } catch {}
    setTimeout(() => process.exit(0), 800);
  },

  async update(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    if (!fs.existsSync(path.join(config.root, '.git'))) return ctx.reply(ctx.t('update_no_git'));
    const status = await ctx.sendStatus(ctx.t('processing'));
    try {
      const out = await new Promise((resolve, reject) => {
        const p = spawn('git', ['pull', '--ff-only'], { cwd: config.root });
        let s = '';
        p.stdout.on('data', (d) => (s += d));
        p.stderr.on('data', (d) => (s += d));
        p.on('error', reject);
        p.on('close', (code) => (code === 0 ? resolve(s) : reject(new Error(s.slice(-500) || `git exit ${code}`))));
        setTimeout(() => {
          try {
            p.kill('SIGKILL');
          } catch {}
        }, 120000);
      });
      if (/already up to date/i.test(out)) {
        await status.edit(ctx.t('update_done', { out: truncate(out, 800) }));
        return;
      }
      await status.edit(ctx.t('update_done', { out: truncate(out, 800) }));
      setTimeout(() => process.exit(0), 1500);
    } catch (e) {
      await status.edit(ctx.t('update_failed', { error: truncate(e.message, 400) }));
    }
  },

  async eval(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    await ctx.reply(ctx.t('eval_not_ported'));
  },

  async doctor(ctx) {
    if (!ctx.isSudo()) return ctx.reply(ctx.t('sudo_only'));
    const lines = [ctx.t('doctor_title')];
    const d = await lunyx.doctor().catch((e) => ({ ok: false, version: e.message }));
    lines.push(ctx.t('doctor_lunyx', { status: d.ok ? `${d.version} (${d.bin})` : `NOT WORKING — ${d.version || 'missing'} · run: npm run setup:lunyx` }));
    const si = lunyx.sessionInfo();
    lines.push(ctx.t('doctor_lunyx_session', { status: lunyxSessionText(si), dir: si.configDir }));
    // ffmpeg: system first, then ffmpeg-static bundled with baileys-mod
    let ff = null;
    const ffCandidates = [process.env.FFMPEG_PATH, 'ffmpeg', path.join(config.root, 'node_modules', 'ffmpeg-static', 'ffmpeg')];
    for (const cand of ffCandidates.filter(Boolean)) {
      try {
        ff = cand.includes('/') ? fs.existsSync(cand) && cand : cand;
        if (ff) break;
      } catch {}
    }
    if (!ff) {
      const v = await new Promise((res) => {
        const p = spawn('ffmpeg', ['-version']);
        let s = '';
        p.stdout.on('data', (x) => (s += x));
        p.stderr.on('data', (x) => (s += x));
        p.on('error', () => res(null));
        p.on('close', () => res(s.split('\n')[0] || 'found'));
      });
      ff = v;
    }
    lines.push(ctx.t('doctor_ffmpeg', { status: ff ? String(ff) : 'NOT FOUND — install ffmpeg (or rely on ffmpeg-static from baileys-mod)' }));
    const api = ['dialCall', 'offerCall', 'connectCall', 'joinCall', 'joinGroupCall', 'answerCall', 'getCallInfo', 'hangupCall'];
    const missing = api.filter((k) => typeof ctx.runtime.sock[k] !== 'function');
    lines.push(ctx.t('doctor_baileys', { status: missing.length ? `MISSING: ${missing.join(', ')} (wrong baileys package?)` : 'all call methods present' }));
    lines.push(ctx.t('doctor_calls', { count: ctx.runtime.players.active().filter((p) => p.hasSession).length }));
    await ctx.reply(lines.join('\n'));
  },
};

/** Force-play a ready track (radio/TV): joins group call if needed, like the
 *  Telegram radio/TV callbacks which force_add the stream. */
async function forceTrackIntoPlayer(ctx, track, announceText, status = null) {
  const { players } = ctx.runtime;
  const { player, mode } = ctx.playPlayerForNewTracks();
  if (mode === 'group') {
    try {
      await players.ensureGroupSession(player);
    } catch (e) {
      await ctx.reply(e.code === 'NO_ACTIVE_VC' ? ctx.t('no_active_vc') : `⚠️ ${e.message}`);
      return;
    }
  }
  track.requestedByName = track.requestedByName || ctx.m.pushName || '';
  await player.enqueue(track, { force: true });
  const text = announceText;
  if (status) await status.edit(text);
  else await ctx.reply(text);
  await playLog(ctx.runtime, ctx.chatJid, track);
}

async function dialFlow(ctx, peerJid, { video = false, query = '' } = {}) {
  const { players, logger } = ctx.runtime;
  const { t, reply } = ctx;
  const player = players.getOrCreateDM(peerJid, ctx.chatJid);
  if (query) {
    const status = await ctx.sendStatus(t('play_searching'));
    try {
      const r = await queueFromArg(ctx, player, query, { video });
      if (r) {
        await status.edit(
          t('play_queued', { position: r.position, title: truncate(r.track.title, 100), duration: r.track.duration || 'Live', user: '', url: r.track.url || '' })
        );
      } else {
        await status.edit(t('play_usage'));
      }
    } catch (e) {
      await status.edit(`⚠️ ${truncate(e.message, 300)}`);
      return;
    }
  }
  if (player.hasSession) {
    await reply(t('call_accepted'));
    return;
  }
  const toLabel = toNumberId(peerJid) || peerJid;
  await reply(t('call_ringing', { to: toLabel }));
  try {
    await players.dialDM(player, peerJid, { video });
    logger.info?.(`[commands] outgoing ${video ? 'video' : 'voice'} call to ${peerJid} id=${player.callId}`);
  } catch (e) {
    await reply(t('call_failed', { error: truncate(e.message, 300) }));
  }
}

async function sendDownload(ctx, video) {
  const { t, reply, sendStatus, runtime } = ctx;
  if (!ctx.args && !ctx.quoted) return reply(t(video ? 'video_usage' : 'song_usage'));
  const status = await ctx.sendStatus(t('play_searching'));
  let lastPct = -1;
  const onProgress = (pct) => {
    const p = Math.round(pct);
    if (Math.abs(p - lastPct) >= 5) {
      lastPct = p;
      status.editThrottled(`${t('play_downloading', { title: '…', pct: p + '%' })}`, 2500).catch(() => {});
    }
  };
  try {
    const res = await lunyx.downloadForSend(ctx.args, { video, onProgress });
    if (!res) {
      await status.edit(t('search_no_results', { query: truncate(ctx.args, 60) }));
      return;
    }
    const title = res.meta?.title || path.basename(res.file);
    await status.edit(t('sending_file', { title: truncate(title, 80) }));
    const buf = fs.readFileSync(res.file);
    const content = video
      ? { video: buf, caption: truncate(title, 200), fileName: path.basename(res.file) }
      : { audio: buf, mimetype: 'audio/mpeg', fileName: path.basename(res.file) };
    await runtime.sock.sendMessage(ctx.chatJid, content, { quoted: ctx.m });
    // clean up status placeholder
    if (status.key) {
      try {
        await runtime.sock.sendMessage(ctx.chatJid, { delete: status.key });
      } catch {}
    }
  } catch (e) {
    runtime.logger.warn?.(`[download] failed: ${e.message}`);
    const hint =
      e instanceof lunyx.LunyxError && e.badauth
        ? '\nYour lunyx-dl session was rejected by Google (badauth) — owner: !ytlogin again, or !ytlogout + !ytlogin. !doctor shows session state.'
        : e instanceof lunyx.LunyxError && e.needsLogin
          ? '\nTip: npm run lunyx:login (or !ytlogin as owner)'
          : '';
    await status.edit(t('file_send_failed', { error: truncate(e.message, 300) }) + hint);
  }
}

const ALIASES = {
  alive: 'ping',
  playing: 'queue',
  next: 'skip',
  end: 'stop',
  leave: 'stop',
  vcall: 'call',
  vcallme: 'callme',
  '247': 's247',
  ac: 'activevc',
  reload: 'admincache',
  unauth: 'auth',
  whitelist: 'unblacklist',
  addsudo: 'sudo',
  delsudo: 'sudo',
  rmsudo: 'sudo',
  listsudo: 'sudo',
  sudolist: 'sudo',
  seekback: 'seek',
  seekfwd: 'seek',
  forward: 'seek',
  language: 'lang',
  exec: 'eval',
  ytdl: 'song',
  dl: 'song',
};

// blacklist handler distinguishes unblacklist/whitelist by ctx._cmd; keep the
// raw command available on ctx during dispatch (set in handleMessage wrapper below).
const HANDLERS_WITH_RAW = HANDLERS;

module.exports = {
  handleMessage,
  announceNowPlaying,
  editNowPlaying,
  // exposed for tests / debugging
  _internal: { extractText, unwrapMessage, senderIds, senderNumber, mediaInfoOf, ALIASES, HANDLERS },
};
