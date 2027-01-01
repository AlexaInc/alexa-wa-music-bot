# Alexa WA Music Bot — WhatsApp port of AlexaxMusic
# baileys-mod needs unfiltered UDP for call media: run with host networking
# (or make sure UDP egress is open). See README "Deployment".
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      git \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
# @alexainc/baileys-mod is installed from GitHub (not on npm):
#   "github:AlexaInc/baileys-mod" in package.json dependencies.
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY scripts ./scripts

# Pinned yt-dlp release binary (SHA-256 verified; also runs via postinstall).
RUN node scripts/install-ytdlp.mjs

RUN mkdir -p auth_state data downloads bin
VOLUME ["/app/auth_state", "/app/data", "/app/downloads"]

ENV PORT=7860
EXPOSE 7860
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7860)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]
