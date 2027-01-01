# Multi-stage build: compile with devDependencies, ship with --omit=dev.
# The phantom-dependency lint ban (eslint.config.mjs) exists precisely so this
# image cannot be missing a transitively-resolved package at runtime.

# Every RUN uses the build machine's own platform, so building the x86_64
# production image on an ARM64 machine never runs Node under emulation. The
# compiled output is the same on every platform.
FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.refs.json tsconfig.build.json ./
COPY src ./src
COPY web ./web
ENV API_ORIGIN=http://api:3000
RUN npm run build:web
RUN npm run build:api

FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:26-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Better Auth has optional peers for other frameworks and the Drizzle CLI.
# The API only needs the runtime adapter and the PostgreSQL driver. Omitting
# optional dependencies leaves no platform-specific binaries, so this tree runs
# on any target. Install scripts are off because they would run for the build
# platform; no production dependency needs one.
RUN npm ci --omit=dev --omit=optional --ignore-scripts

FROM public.ecr.aws/docker/library/node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY infra/web.mjs ./web/server.mjs
# Migrations ride along so `node dist/infra/db/migrate.js` works in-container.
COPY src/infra/db/migrations ./dist/infra/db/migrations
USER node
# Default to the API; override for the worker:
#   docker run <image> node dist/worker/index.js
CMD ["node", "dist/api/index.js"]
