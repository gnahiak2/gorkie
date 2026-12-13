FROM oven/bun:1.4.2-slim AS build

WORKDIR /app

# package.json declares patchedDependencies, and `bun install` fails on a frozen
# lockfile when the patch files are missing.
COPY package.json bun.lock ./
COPY patches ./patches
# --ignore-scripts skips the root `prepare` script, which runs `lefthook install`
# and needs git plus a .git directory that the build context does not carry.
RUN bun install --frozen-lockfile --ignore-scripts

COPY . .
RUN bun run build

FROM oven/bun:1.4.2-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
  PROJECT_ROOT=/app

# Migrations are read from $PROJECT_ROOT/drizzle at boot, and skills from
# $PROJECT_ROOT/workspace/skills.
COPY --from=build --chown=bun:bun /app/.mastra/output ./.mastra/output
COPY --from=build --chown=bun:bun /app/drizzle ./drizzle
COPY --from=build --chown=bun:bun /app/workspace/skills ./workspace/skills

USER bun

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", ".mastra/output/index.mjs"]
