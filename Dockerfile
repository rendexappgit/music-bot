FROM node:22-bookworm-slim

# ffmpeg decodes audio; yt-dlp (latest standalone build) resolves SoundCloud/YouTube/Bandcamp URLs.
# YouTube needs a JS runtime: point yt-dlp at the image's node.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ADD https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux /usr/local/bin/yt-dlp
RUN chmod 755 /usr/local/bin/yt-dlp \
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
