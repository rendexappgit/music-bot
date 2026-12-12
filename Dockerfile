FROM node:22-bookworm-slim

# ffmpeg decodes audio; yt-dlp (pinned standalone build, sha256 checked) resolves SoundCloud/YouTube/Bandcamp URLs.
# To update: new tag from github.com/yt-dlp/yt-dlp/releases, hash of yt-dlp_linux from that release's SHA2-256SUMS.
# YouTube needs a JS runtime: point yt-dlp at the image's node.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ARG YT_DLP_VERSION=2026.12.06
ARG YT_DLP_SHA256=babeaad74de6d6457ea026b3934fff8de57e0d65a353d93895957af07c427046
ADD https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp_linux /usr/local/bin/yt-dlp
RUN echo "${YT_DLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c - \
 && chmod 755 /usr/local/bin/yt-dlp \
 && echo "--js-runtimes node" > /etc/yt-dlp.conf \
 && yt-dlp --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src

ENV NODE_ENV=production PORT=3003 HOST=0.0.0.0
EXPOSE 3003
USER node
CMD ["node", "src/index.js"]
