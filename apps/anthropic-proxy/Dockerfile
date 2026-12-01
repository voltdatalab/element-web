# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
FROM node:26.7.0-bookworm-slim
WORKDIR /app
RUN npm install --global pnpm@12.11.2 --ignore-scripts
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY apps/anthropic-proxy/package.json ./apps/anthropic-proxy/package.json
RUN pnpm --filter @voltdatalab/anthropic-proxy install --prod --frozen-lockfile --ignore-scripts
COPY apps/anthropic-proxy/src ./apps/anthropic-proxy/src
# The credential volume: only the proxy's user can enter it.
RUN mkdir /data && chown node:node /data && chmod 0700 /data
USER node
# The store lock is flock(2) through /usr/bin/flock on the credential directory.
RUN cd /data && /usr/bin/flock -xn 3 3<.
ENV ANTHROPIC_PROXY_CREDENTIAL_FILE=/data/credential.json HOST=0.0.0.0 PORT=8788
EXPOSE 8788
ENTRYPOINT ["node", "apps/anthropic-proxy/src/cli.ts"]
CMD ["serve"]
