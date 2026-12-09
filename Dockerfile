FROM node:26-bookworm-slim

LABEL app=stealth-browser-api

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    SCREEN=1920x1080x24 \
    LANG=en_GB.UTF-8 \
    TZ=Europe/London \
    PROFILE_DIR=/data/profile \
    PORT=3000

# update.sh sets this to the current time, so everything below is rebuilt: the latest Debian
# security fixes and the latest Chrome stable. Ordinary builds leave it empty and use the cache.
ARG REFRESH=

# Xvfb for headed Chrome, tini as PID 1, a reasonable set of fonts (sites fingerprint font lists)
RUN echo "refresh: ${REFRESH:-none}" \
 && apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends \
        xvfb xauth tini ca-certificates tzdata \
        fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 # Real Google Chrome (not Chromium): Patchright's recommended, least-detectable setup
 && npx patchright install --with-deps chrome \
 && rm -rf /var/lib/apt/lists/* /root/.npm

COPY src ./src
COPY entrypoint.sh ./

RUN chmod +x entrypoint.sh \
 && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
 && mkdir -p /data/profile \
 && chown -R node:node /data

USER node
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
    CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/entrypoint.sh"]
