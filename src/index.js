'use strict';
/**
 * Alexa WA Music Bot — entrypoint.
 * WhatsApp voice/video-call streaming bot built on @alexainc/baileys-mod
 * (AlexaInc/baileys-mod), the WhatsApp port of AlexaInc/AlexaxMusic.
 *
 *   node src/index.js              QR login (first run)
 *   node src/index.js --pairing    pairing-code login (WA_NUMBER in .env)
 *   node src/index.js --doctor     environment check, no WhatsApp login
 *
 * ⚠️ Automating WhatsApp calls can get a number banned. Use a throwaway
 *    number for the bot account (same warning as baileys-mod's music-bot).
 */
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const pino = require('pino');

const { config, toNumberId } = require('./config');
const { Store } = require('./store');
const i18n = require('./i18n');
const ytdlp = require('./ytdlp');
const sources = require('./sources');
const tvMod = require('./tv');
const { PlayerManager } = require('./player');
const commands = require('./commands');

fs.mkdirSync(config.downloadDir, { recursive: true });
fs.mkdirSync(path.dirname(config.storeFile), { recursive: true });
try {
  fs.mkdirSync(config.authDir, { recursive: true });
} catch {}

const logStream = fs.createWriteStream(config.logFile, { flags: 'a' });
const logger = pino(
  { level: config.logLevel },
  pino.multistream([{ stream: process.stdout }, { stream: logStream }])
);
ytdlp.setLogger(logger);
sources.setLogger(logger);
tvMod.setLogger(logger);
// Hardcoded TV list: prime now, auto-refresh every 30 minutes in background.
tvMod.startAutoRefresh();
// Gist cookie links (YT_COOKIES_URLS): prime yt-dlp's cookies.txt now,
// then refresh every 6h (no-op when no links configured).
ytdlp.startCookiesAutoRefresh();

const USE_PAIRING = process.argv.includes('--pairing') || config.pairing;

const store = new Store(config.storeFile);
let baileys = null;
try {
  baileys = require('@alexainc/baileys-mod');
} catch (e) {
  logger.error(`[boot] cannot load @alexainc/baileys-mod (${e.message}). Run: npm install`);
  if (!process.argv.includes('--doctor')) process.exit(1);
}

const runtime = {
  sock: null,
  baileys,
  store,
  players: null,
  logger,
  bootAt: Date.now(),
  adminCache: new Map(),
  cooldowns: new Map(),
  chatChains: new Map(),
  _botNumber: '',
  _botLid: '',
  _callHints: new Map(),
  ownerNumber() {
    return config.ownerNumber || this._botNumber || '';
  },
  ownerLid() {
    return config.ownerLid || this._botLid || '';
  },
};
runtime.players = new PlayerManager(null, {
  logger,
  getAudioPreset: () => store.getAudioPreset() || config.audioPreset,
  hooks: {
    onNowPlaying: (player, track) => {
      commands.announceNowPlaying(runtime, player, track).catch((e) =>
        logger.debug?.(`[now-playing] ${e.message}`)
      );
    },
    onPlayerClosed: (player) => {
      logger.info(`[player] ${player.key} removed (session closed)`);
    },
    onIdleEnd: async (player) => {
      logger.info(`[player] ${player.key} idle — auto-ending`);
      try {
        const lang = store.getLang(player.announceJid);
        await runtime.sock?.sendMessage(player.announceJid, {
          text: i18n.t('stopped_by', lang, { user: 'Auto-end (idle)' }),
        });
      } catch {}
      await runtime.players.hangup(player);
    },
  },
});

/* ------------------------------------------------------------------ */
/* --doctor                                                            */
/* ------------------------------------------------------------------ */

async function runDoctor() {
  console.log(`\n=== ${config.botName} doctor ===\n`);
  const d = await ytdlp.doctor();
  console.log(`yt-dlp : ${d.ok ? `OK  ${d.version}  (${d.bin})` : `FAIL (${d.bin}) ${d.version || ''}`}`);
  if (!d.ok) console.log('           install: npm install (auto-download) or npm run setup:ytdlp');

  const ffP = spawn('ffmpeg', ['-version']);
  const ffLine = await new Promise((res) => {
    let s = '';
    ffP.stdout.on('data', (x) => (s += x));
    ffP.stderr.on('data', (x) => (s += x));
    ffP.on('error', () => res(null));
    ffP.on('close', () => res((s.split('\n')[0] || '').trim() || 'found'));
  }).catch(() => null);
  let ffStatic = null;
  try {
    ffStatic = require.resolve('ffmpeg-static');
  } catch {}
  console.log(`ffmpeg   : ${ffLine || (ffStatic ? `via ffmpeg-static (${ffStatic})` : 'NOT FOUND — install ffmpeg or npm install (baileys-mod bundles ffmpeg-static)')}`);

  if (baileys) {
    console.log(`baileys  : @alexainc/baileys-mod loaded, makeWASocket=${typeof baileys.makeWASocket}`);
  } else {
    console.log('baileys  : NOT INSTALLED — run: npm install');
  }
  const ownerPreset = store.getAudioPreset();
  console.log(`audio    : preset=${ownerPreset || config.audioPreset} (${ownerPreset ? 'owner-set via !quality' : 'env/default'}; change with !quality in chat)`);
  console.log(`node     : ${process.version}`);
  console.log(`downloads: ${config.downloadDir} (exists: ${fs.existsSync(config.downloadDir)})`);
  console.log(`auth dir : ${config.authDir}`);
  console.log('');
  process.exit(d.ok && !!baileys ? 0 : 1);
}

/* ------------------------------------------------------------------ */
/* health server (AlexaxMusic serves /health on PORT)                  */
/* ------------------------------------------------------------------ */

if (config.port) {
  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      const body = JSON.stringify({
        ok: true,
        bot: config.botName,
        whatsappConnected: !!runtime.sock?.user,
        activePlayers: runtime.players.active().length,
        uptimeSec: Math.round((Date.now() - runtime.bootAt) / 1000),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  server.listen(config.port, '0.0.0.0', () => logger.info(`[health] listening on :${config.port}/health`));
}

/* ------------------------------------------------------------------ */
/* WhatsApp connection                                                 */
/* ------------------------------------------------------------------ */

let reconnectTimer = null;
let shuttingDown = false;

async function start() {
  if (!baileys) return;
  const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = baileys;
  const { Boom } = require('@hapi/boom');

  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  const sock = makeWASocket({
    version,
    logger: logger.child({ module: 'wa' }),
    printQRInTerminal: !USE_PAIRING,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: [config.botName, 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: true, // show online presence on connect/reconnect
  });
  runtime.sock = sock;
  runtime.players.sock = sock;
  for (const p of runtime.players.players.values()) p.sock = sock;
  if (sock.user?.id) runtime._botNumber = toNumberId(sock.user.id);
  if (sock.user?.lid) runtime._botLid = toNumberId(sock.user.lid);

  if (USE_PAIRING && !sock.authState.creds.registered) {
    if (!config.waNumber) {
      logger.error('[wa] --pairing needs WA_NUMBER in .env (e.g. 94771234567)');
      process.exit(1);
    }
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(config.waNumber);
        logger.info(`[wa] PAIRING CODE: ${code.match(/.{4}/g)?.join('-') || code}`);
      } catch (e) {
        logger.error(`[wa] pairing code failed: ${e.message}`);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr && !USE_PAIRING) {
      logger.info('[wa] scan the QR above (or restart with --pairing + WA_NUMBER)');
    }
    if (connection === 'open') {
      runtime._botNumber = toNumberId(sock.user?.id || '') || runtime._botNumber;
      if (sock.user?.lid) runtime._botLid = toNumberId(sock.user.lid);
      logger.info(`✅ ${config.botName} online as ${sock.user?.name || sock.user?.id || '?'}`);
      logger.info('[wa] Start a group voice/video chat, add the bot, then send !play <song>');
      const d = ytdlp.doctor();
      d.then((r) => {
        if (!r.ok) logger.warn(`[ytdlp] binary check failed (${r.bin}) — run: npm run setup:ytdlp`);
      }).catch(() => {});
    }
    if (connection === 'close') {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      logger.warn(`[wa] connection closed (code=${code}, loggedOut=${loggedOut})`);
      if (!loggedOut && !shuttingDown) {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => start().catch((e) => logger.error(`[wa] restart failed: ${e.message}`)), 3000);
      } else if (loggedOut) {
        logger.error('[wa] logged out — delete auth_state and pair again');
      }
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const m of messages) {
      if (!m?.message || m.key?.fromMe) continue;
      const chatJid = m.key.remoteJid;
      // Presence: mark seen (blue ticks) + show typing while handling.
      // Best-effort only -- presence failures must never block commands.
      const chatType = chatJid && (chatJid.endsWith('@s.whatsapp.net') || chatJid.endsWith('@lid') || chatJid.endsWith('@g.us'));
      if (chatType) {
        sock.readMessages([m.key]).catch(() => {});
        sock.sendPresenceUpdate('composing', chatJid).catch(() => {});
      }
      // Keep typing alive during long commands (e.g. yt-dlp downloads).
      const typingTimer = chatType ? setInterval(() => sock.sendPresenceUpdate('composing', chatJid).catch(() => {}), 8000) : null;
      // Serialise per chat so rapid !play commands keep queue order.
      const prev = runtime.chatChains.get(chatJid) || Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(() => commands.handleMessage(runtime, m))
        .catch((e) => logger.error(`[commands] unhandled: ${e.stack || e.message}`))
        .finally(() => {
          if (chatType) {
            clearInterval(typingTimer);
            sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
          }
        });
      runtime.chatChains.set(chatJid, next);
    }
  });

  sock.ev.on('call', async (calls) => {
    for (const call of calls || []) {
      try {
        await handleCallEvent(sock, call);
      } catch (e) {
        logger.error(`[call] ${call.status} ${call.id} failed: ${e.message}`);
      }
    }
  });

  return sock;
}

/**
 * Find (or create) the DM player for an incoming call. The caller may
 * arrive by @lid while the queued DM player is keyed by phone JID (or the
 * reverse), so resolve across formats — direct key forms first, then
 * Baileys' learned LID↔PN mapping.
 */
async function findDMPlayerForCall(sock, callFrom) {
  const players = runtime.players;
  const digits = toNumberId(callFrom);
  let player =
    players.getDM(callFrom) ||
    (digits ? players.getDM(`${digits}@s.whatsapp.net`) : null) ||
    (digits ? players.getDM(`${digits}@lid`) : null);
  if (player) return player;
  try {
    const lm = sock.signalRepository?.lidMapping;
    if (lm) {
      const other = callFrom.endsWith('@lid')
        ? await lm.getPNForLID?.(callFrom)
        : await lm.getLIDForPN?.(callFrom);
      if (other) {
        const od = toNumberId(other);
        player =
          players.getDM(other) ||
          (od ? players.getDM(`${od}@s.whatsapp.net`) : null) ||
          (od ? players.getDM(`${od}@lid`) : null);
      }
    }
  } catch {}
  return player || players.getOrCreateDM(callFrom, callFrom);
}

async function handleCallEvent(sock, call) {
  const isGroup = !!call.isGroup || !!call.groupJid || String(call.from || '').endsWith('@call');
  logger.info(
    `[call] status=${call.status} id=${call.id} from=${call.from} group=${isGroup} groupJid=${call.groupJid || ''} video=${!!call.isVideo}`
  );

  if (call.status === 'offer') {
    if (isGroup) {
      // Group voice chat discovered (passive cache in baileys-mod is now
      // populated). The bot joins when someone sends !play — like pytgcalls
      // bots which join on first play command.
      return;
    }
    const peerJid = call.from;
    const player = await findDMPlayerForCall(sock, peerJid);
    if (player.hasSession) return; // already in a call with this peer
    const queuedIntent = player.queue.length > 0;
    const shouldAnswer = config.autoAnswerCalls || queuedIntent;
    if (shouldAnswer) {
      await runtime.players.answerIncoming(player, call);
      const lang = store.getLang(peerJid);
      await sock
        .sendMessage(peerJid, { text: i18n.t('call_accepted', lang) })
        .catch(() => {});
      return;
    }
    if (config.rejectIncomingCalls) {
      await sock.rejectCall(call.id, call.from).catch(() => {});
      return;
    }
    // Ring out, but tell the caller (throttled) how to reach the bot.
    const lastHint = runtime._callHints.get(peerJid) || 0;
    if (Date.now() - lastHint > 10 * 60 * 1000) {
      runtime._callHints.set(peerJid, Date.now());
      const lang = store.getLang(peerJid);
      await sock
        .sendMessage(peerJid, { text: i18n.t('callme_usage', lang) })
        .catch(() => {});
    }
    return;
  }

  if (call.status === 'accept') {
    const player = runtime.players.findByCallId(call.id);
    if (player && player.mode === 'dm' && !player.accepted) {
      await runtime.players.onCallAccepted(player);
      const lang = store.getLang(player.announceJid);
      await sock
        .sendMessage(player.announceJid, { text: i18n.t('call_accepted', lang) })
        .catch(() => {});
    }
    return;
  }

  if (['terminate', 'reject', 'timeout'].includes(call.status)) {
    const player = runtime.players.findByCallId(call.id);
    if (player && !player.hasSession) {
      // Still-ringing outgoing call ended: keep queued tracks for a retry.
      player.accepted = false;
      player.callId = null; // no longer ringing — next DM !play may re-dial
      logger.info(`[call] ${player.key} call ended before accept (${call.status}); queue kept`);
    }
    // Live sessions clean themselves up via the session 'closed' event.
  }
}

/* ------------------------------------------------------------------ */

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[boot] ${signal} — shutting down`);
  clearTimeout(reconnectTimer);
  try {
    for (const p of [...runtime.players.players.values()]) {
      if (p.hasSession) await runtime.players.hangup(p).catch(() => {});
    }
  } catch {}
  try {
    runtime.sock?.end?.();
  } catch {}
  store.save();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => logger.error(`[boot] unhandledRejection: ${e?.stack || e}`));

if (process.argv.includes('--doctor')) {
  runDoctor().catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  logger.info(`[${config.botName}] starting… (yt-dlp: ${ytdlp.ytdlpBinPath()})`);
  start().catch((e) => {
    logger.error(`[boot] fatal: ${e.stack || e.message}`);
    process.exit(1);
  });
}
