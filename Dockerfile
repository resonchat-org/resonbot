FROM oven/bun:1.4.5 AS bun
FROM node:24-bookworm-slim AS nodebase

FROM rust:bookworm AS pq
COPY --from=nodebase /usr/local/bin/node /usr/local/bin/node
RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler
WORKDIR /pq
COPY vendor/pq-omemo-2/ ./
WORKDIR /pq/ts
RUN node scripts/build-native.ts

FROM nodebase AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
RUN npm install -g pnpm@12.4.2
COPY . .
COPY --from=pq /pq/ts/native ./vendor/pq-omemo-2/ts/native
RUN pnpm install --frozen-lockfile && pnpm run build && pnpm run check && pnpm test
RUN pnpm install --prod --frozen-lockfile --force

FROM bun
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/vendor/xmppts ./vendor/xmppts
COPY --from=build /app/vendor/pq-omemo-2/ts ./vendor/pq-omemo-2/ts
COPY --from=build /app/dist ./dist
COPY --from=build /app/plugins ./plugins
COPY --from=build /app/packages ./packages
COPY bunfig.toml package.json ./
RUN mkdir /app/data && chown bun:bun /app/data
USER bun
ENTRYPOINT ["bun", "dist/main.js"]
