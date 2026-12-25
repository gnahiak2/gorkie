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
# Mastra's own install of the output has no lockfile, and `postbuild` repeats it
# with one.
RUN MASTRA_BUILD_SKIP_INSTALL=true bun run build

FROM oven/bun:1.4.2-slim AS runtime

# Everything below /usr is read-only inside the sandbox, so every tool a command
# may need is installed here, system-wide. bubblewrap runs the commands, git and
# util-linux (setpriv) serve the bot itself.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bubblewrap tini curl ca-certificates gnupg git fd-find ripgrep imagemagick \
    ffmpeg python3-pip python3-pil expect zip unzip jq util-linux \
  && mkdir -p /etc/git/disabled-hooks \
  && git config --system core.hooksPath /etc/git/disabled-hooks \
  && ln -sf "$(command -v fdfind)" /usr/local/bin/fd \
  && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends nodejs gh \
  && rm -rf /var/lib/apt/lists/*

# Browsers install under /opt, which the sandbox mounts read-only. The sandbox's
# HOME is a per-thread directory, so nothing may default to a home cache.
ENV CLOAKBROWSER_CACHE_DIR=/opt/cloakbrowser

RUN python3 -m pip install --no-cache-dir --break-system-packages --no-user \
    pillow matplotlib numpy pandas requests gTTS SpeechRecognition pydub cloakbrowser \
  && { python3 -c "from cloakbrowser.download import ensure_binary; ensure_binary()" \
    || echo "CloakBrowser binary not downloaded (recent versions need a license key); the wrapper falls back to the plain browser"; } \
  && mkdir -p /opt/agent-browser-home \
  && npm config --global set prefix /usr/local \
  && npm install -g agent-browser wrangler \
  && HOME=/opt/agent-browser-home sh -c 'yes | agent-browser install --with-deps' \
  && mv /usr/local/bin/agent-browser /usr/local/bin/agent-browser-real
# A stable path to the versioned Chrome for Testing, which the wrapper falls
# back to when CloakBrowser is unavailable.
RUN ln -s "$(ls -d /opt/agent-browser-home/.agent-browser/browsers/chrome-* | head -1)" /opt/agent-browser-home/chrome
COPY --chmod=0755 workspace/stealth-browser.sh /usr/local/bin/agent-browser

WORKDIR /app

ENV NODE_ENV=production \
  PROJECT_ROOT=/app \
  SANDBOX_ROOT=/sandbox \
  SANDBOX_CGROUP_ROOT=/sys/fs/cgroup/gorkie

# Migrations are read from $PROJECT_ROOT/drizzle at boot, and skills from
# $PROJECT_ROOT/workspace/skills.
COPY --from=build --chown=bun:bun /app/.mastra/output ./.mastra/output
COPY --from=build --chown=bun:bun /app/drizzle ./drizzle
COPY --from=build --chown=bun:bun /app/workspace/skills ./workspace/skills
COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN mkdir -p /sandbox && chown bun:bun /sandbox

# Slack webhook listener. Put an HTTPS reverse proxy in front of this port.
EXPOSE 3000

# The entrypoint starts as root only to prepare cgroups where it can and to hand
# /sandbox to `bun`, then drops to `bun` with every capability removed.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["bun", ".mastra/output/index.mjs"]
