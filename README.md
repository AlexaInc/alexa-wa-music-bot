# Alexa WA Music Bot

WhatsApp **voice/video-call streaming music bot** — a port of
[AlexaInc/AlexaxMusic](https://github.com/AlexaInc/AlexaxMusic) (the Telegram
`pytgcalls` streaming bot) to WhatsApp, built on
[@alexainc/baileys-mod](https://github.com/AlexaInc/baileys-mod) call media
with [lunyx-dl](https://github.com/AlexaInc/lunyx-dl) as the YouTube backend.

> ⚠️ **Warning:** Automating WhatsApp (especially calls) can get the number
> restricted/banned. Use a **throwaway number** for the bot account — same
> warning as baileys-mod's own music-bot example.

## How it works

```
WhatsApp messages ──► commands.js ──► player.js ──► baileys-mod WACallMediaSession (native queue mode)
                        │                │                    ▲ append/seek/pause, MLow encoding
                        │                │                    │
                        └──► sources.js ─┴──► lunyx-dl ──► YouTube (search / info / download, cached in downloads/)
                        └──► radio.js / tv.js ──► direct HLS/MP3 streams (44 SL radio stations, 6,800+ TV channels)
```

- **Group voice chats:** someone starts a group voice/video chat and adds the
  bot; `!play` joins the active call (`getCallInfo` → `joinCall`) and streams
  into it. There is no way to start a *group* call bot-side — WhatsApp
  requires a human-started call, exactly like Telegram VC bots join on `!play`.
  With **no active voice chat**, group `!play` refuses with a warning and
  queues/downloads nothing.
- **1:1 DMs:** `!play` in DM with no live call makes the bot **ring you**
  automatically — accept the call and the queued tracks start streaming
  (further `!play`s append to the queue; a rejected call keeps the queue for
  the next `!play`/`!callme` re-dial). `!callme` / `!vcallme` rings you on
  demand. Incoming calls to the bot number can be auto-answered
  (`AUTO_ANSWER_CALLS=true`) so a caller hears the queued DM tracks.
- **Playback engine:** baileys-mod's native queue mode (`session.append()`),
  which — unlike `streamAudio()` — supports real **pause / resume / seek**
  (input-seek resume), FIFO queueing and `trackStart`/`queueUpdate` events.
  The bot keeps a metadata mirror of the queue for `!queue`, `!remove`,
  `!shuffle` (implemented as clear + re-append on the native queue).
- **YouTube:** [lunyx-dl v1.0.0](https://github.com/AlexaInc/lunyx-dl/releases/tag/v1.0.0)
  (Go InnerTube downloader, embedded ffmpeg/ejs solver) — no yt-dlp, no
  cookies file. Search, `--info` metadata, audio (opus) and video downloads
  with progress reporting, a per-video-id cache and download de-duplication.

## Requirements

- **Node ≥ 20**
- **ffmpeg** on PATH — or rely on the `ffmpeg-static` binary bundled by
  baileys-mod (the doctor check reports which it found)
- Outbound network to YouTube, WhatsApp websockets, and **raw UDP egress**
  (call media). On Docker use `--network host` (or equivalent UDP mapping).
- Git (to install `@alexainc/baileys-mod` from GitHub in step 1 below)

## Quick start

```bash
git clone <this repo> alexa-wa-music-bot && cd alexa-wa-music-bot

# 1. dependencies (baileys-mod comes from GitHub, it is not on npm).
#    The postinstall hook automatically downloads the pinned lunyx-dl
#    v1.0.0 binary into ./bin (SHA-256 verified) as part of npm install.
npm install

# 2. (only if the postinstall download failed, e.g. you were offline)
npm run setup:lunyx

# 3. Google sign-in for lunyx-dl (once; mints a session automatically)
npm run lunyx:login        # open google.com/device, enter the code

# 4. configure
cp .env.example .env       # set OWNER_NUMBER, optionally WA_NUMBER

# 5. environment check (no WhatsApp login)
npm run doctor

# 6. run — scan the QR with the bot number's WhatsApp
npm start
#    …or pairing-code login instead of QR:
# npm run start:pairing   (needs WA_NUMBER in .env)
```

Then, in a WhatsApp group: start a voice chat, add the bot, and type:

```
!play never gonna give you up
```

## Commands

Prefix is `!` by default (`/` also works; configurable via `COMMAND_PREFIXES`).

| Command | What it does |
|---|---|
| `!start` / `!help` | intro + command menu (localized) |
| `!ping` (alias `!alive`) | latency + uptime stats |
| `!play <song\|url>` | join the VC and play (YouTube search first hit, URL, playlist, direct file/stream URL, or quoted audio) |
| `!playforce` / `!play -f` | force-play now (like Telegram's `playforce`) |
| `!vplay`, `!vplayforce` | same, with video (optional `720p`/`480p`/`360p` preset) |
| `!queue` (alias `!playing`) | now playing + upcoming list |
| `!pause` `!resume` `!skip` `!stop` | transport controls (`!next`, `!end`, `!leave` aliases) |
| `!seek <sec>` / `!seekback <sec>` | seek forward / back (min 10s, like AlexaxMusic) |
| `!remove <n>` `!shuffle` | edit the upcoming queue |
| `!join` | join the group's active voice chat |
| `!callme` / `!vcallme` | bot calls you (audio / video) in DM |
| `!call <number>` / `!vcall` | bot calls a number (sudo/owner) |
| `!radio [n\|name]` / `!247` | the 44 Sri Lankan stations ported from AlexaxMusic (`!radio` lists them) |
| `!tv [search]` | stream HLS TV channels from AlexaxMusic's `tv-channels.json` (6,800+) |
| `!search <query>` | show lunyx-dl search results |
| `!song <query\|url>` / `!video <...>` | download & send the file in chat (no call) |
| `!stats` | bot + player statistics |
| `!activevc` (alias `!ac`) | list groups with active voice chats (sudo) |
| `!auth <@user>` / `!unauth` | per-group authorized users (can play in admin-only mode) |
| `!admincache` (alias `!reload`) | refresh cached group admins |
| `!blacklist` / `!unblacklist` (+ optional `@user`) | sudo: block a chat or user |
| `!addsudo` `!delsudo` `!listsudo` | owner-managed sudo list |
| `!ytlogin` | owner: lunyx-dl Google sign-in (device code) from chat — no shell needed |
| `!ytlogout` | owner: delete the lunyx-dl session files (fix stale/badauth sessions) |
| `!ytcookies` | owner: refresh the signed-in session from the `YT_COOKIES_URLS` gist links (merged into lunyx-dl's cookies.txt; also auto at boot, every 6h, and on sign-in failures) |
| ~~`!broadcast`~~ | **removed on purpose** — WhatsApp flags/bans mass-broadcast accounts |
| `!settings` | show this group's settings |
| `!playmode` | toggle admin-only play per group |
| `!cmddelete [on\|off]` | auto-delete command messages per group |
| `!lang <en\|si>` | per-chat language (Sinhala subset included, English fallback) |
| `!logger [on\|off]` | now-playing log messages to `LOGGER_CHAT_JID` |
| `!logs` (reply to a message) | DM yourself the bot log tail |
| `!restart` | restart the process (clears download cache like AlexaxMusic) |
| `!update` | `git pull` + restart (sudo) |
| `!doctor` | in-chat environment report (lunyx, ffmpeg, baileys call methods) |
| `!eval` / `!exec` | **intentionally not ported** — remote code execution over WhatsApp chat is not shipped |

Permissions mirror AlexaxMusic: **sudo > auth-user > group admin**, with an
optional per-group admin-only play mode, per-group language/settings, and
blacklists — all persisted in `data/db.json` (the Telegram bot's MongoDB
equivalent).

## Configuration

Everything is environment-driven; see [`.env.example`](.env.example) for the
full annotated list. Key settings:

| Variable | Meaning |
|---|---|
| `OWNER_NUMBER` | your number (digits, country code) — always owner |
| `OWNER_LID` | your WhatsApp LID (digits or `@lid` JID) — owners are matched by number **or** LID, in both addressing formats (same scheme as alexa-v3's `Owner_nb`/`Owner_id`) |
| `WA_NUMBER` + `WA_PAIRING=1` | pairing-code login instead of QR |
| `COMMAND_PREFIXES` | default `!,/` |
| `DURATION_LIMIT_MIN` / `QUEUE_LIMIT` / `PLAYLIST_LIMIT` | AlexaxMusic defaults: 60 min / 20 / 20 |
| `AUTO_END_IDLE_SEC` | leave the VC after idle seconds with empty queue (0 = stay) |
| `AUTO_ANSWER_CALLS` | answer incoming DM calls and stream the caller's queue |
| `LUNYX_AUDIO_FORMAT` | `opus` (default), `mp3`, … (binary path is hardcoded to `<project>/bin/lunyx-dl[.exe]`, auto-downloaded by postinstall) |
| `YT_COOKIES_URLS` | comma-separated gist raw `cookies.txt` links (logged-in youtube.com exports); merged into lunyx-dl's session at boot / 6h / `!ytcookies` / on sign-in failure retries |
| *(hardcoded)* TV list | AlexaxMusic's `tv-channels.json` URL is hardcoded in `src/tv.js`; the list auto-refreshes every 30 minutes in the background (stale list served if a refresh fails) |
| `LOGGER_CHAT_JID` | chat that receives now-playing logs |
| `PORT` | if set, serves `GET /health` (JSON status) |

## Deployment notes

- **Docker:** a `Dockerfile` is included (installs ffmpeg, verifies lunyx-dl
  by SHA-256, volumes for `auth_state/`, `data/`, `downloads/`). Remember
  `--network host` — call media is UDP and will not work behind typical
  Docker NAT port publishing.
- **Auth state** lives in `auth_state/` (baileys multi-file creds). Back it
  up; losing it means re-pairing.
- **Process manager:** run under `pm2`/`systemd`/`screen` — the bot
  auto-reconnects and can self-restart (`!restart`), but a supervisor is
  still recommended.
- **One bot number = one WhatsApp socket.** Call streaming uses the voice
  call infrastructure, so the number must stay logged in and online.

## Project layout

```
src/index.js      entrypoint: login (QR/pairing), call events, health server, --doctor
src/commands.js   WhatsApp message router + all command handlers (AlexaxMusic plugins port)
src/player.js     queue mirror synced to baileys-mod's native call queue; join/dial/answer
src/sources.js    input classification (search/URL/file/stream/playlist) + track resolution
src/lunyx.js      lunyx-dl wrapper: search/info/download/playlist, cache, progress
src/radio.js      44 SL radio stations (ported from AlexaxMusic)
src/tv.js         TV channel list fetch/search (AlexaxMusic tv-channels.json)
src/store.js      JSON store: sudoers, blacklist, auth users, per-group settings/lang
src/i18n.js + src/locales/{en,si}.json
src/config.js     env config (port of AlexaxMusic config.py)
scripts/          install-lunyx.mjs (pinned v1.0.0 + SHA-256), lunyx-login.mjs
test/bot.test.js  unit tests (parsers, store, queue mirror) — run: npm test
```

## Testing

```bash
npm test          # offline unit tests
npm run doctor    # live environment verification (lunyx binary, ffmpeg, baileys)
```

## Troubleshooting

- **`!play` says no active voice chat** — start a group voice/video chat
  first and add the bot to the group; WhatsApp calls must be started by a
  human. `!join` joins an already-active one.
- **Downloads fail / "bot check"** — run `npm run lunyx:login` once (or
  `!ytlogin` from the owner chat) so
  lunyx-dl has a Google session; `!doctor` and `npm run doctor` report
  binary problems precisely.
- **"OAuthLogin HTTP 403: Error=badauth"** — you *are* signed in (the bot
  found your refresh token), but Google rejected converting it into web
  session cookies: the access token in `~/.config/lunyx-dl/credentials.json`
  is stale (Google-side) or the minting bridge is blocked from your server
  IP. Fixes, in order: `!ytlogin` again (fresh token); `!ytlogout` then
  `!ytlogin`; or delete just `access_token`/`expiry` from
  `credentials.json` to force a refresh-token exchange. `!doctor` shows
  the exact session files/expiry the bot sees. If minting stays blocked,
  `!ytlogout` lets lunyx-dl fall back to anonymous downloads. The reliable
  bypass: put browser-exported `cookies.txt` files (logged into
  youtube.com) on gist links in `YT_COOKIES_URLS` (comma-separated,
  multiple allowed) — the bot merges them into lunyx-dl's session at
  boot / every 6h / on `!ytcookies`, no bridge involved. (Downloads also
  auto-retry once after clearing a stale access token on badauth, and
  again after a cookie-link refresh on sign-in failures.)
- **No audio in call** — check `npm run doctor` for ffmpeg, and the log for
  `[call-media]` errors from baileys-mod. MLow-profile peers are handled by
  baileys-mod's bundled encoder (see its `CALLS.md`).
- **QR won't scan** — use pairing mode: set `WA_NUMBER` and
  `npm run start:pairing`.

## Credits

- [AlexaInc/AlexaxMusic](https://github.com/AlexaInc/AlexaxMusic) — original
  Telegram bot whose features, strings, stations and channel list are ported here
- [AlexaInc/baileys-mod](https://github.com/AlexaInc/baileys-mod) — WhatsApp
  socket library with call media (see its `CALLS.md` documentation)
- [AlexaInc/lunyx-dl](https://github.com/AlexaInc/lunyx-dl) — YouTube backend
  (pinned release v1.0.0)
