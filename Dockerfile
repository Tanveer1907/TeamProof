FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends clamav-daemon clamav-freshclam ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /run/teamproof \
    && chown -R node:node /var/lib/clamav
WORKDIR /app
COPY package*.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN npm ci --omit=dev --workspace=apps/api --include-workspace-root=false --no-audit --no-fund \
    && node -e "require('argon2').hash('native-runtime-check')"
COPY apps/api/src apps/api/src
COPY packages/shared/src packages/shared/src
COPY deploy/start.sh /app/start.sh
USER node
ENV NODE_ENV=production
ENTRYPOINT ["/usr/bin/tini","-g","--","bash","/app/start.sh"]
