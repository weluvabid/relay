FROM node:26.14-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@12.27.0 \
    && mkdir -p /app \
    && chown node:node /app

WORKDIR /app

COPY --chown=node:node . .

USER node

RUN pnpm install --frozen-lockfile --prod=false

ARG RELAY_PROCESS=api
ENV RELAY_PROCESS=${RELAY_PROCESS}
ENV NODE_ENV=production

EXPOSE 3000 9464

ENTRYPOINT ["sh", "scripts/container-entrypoint.sh"]
