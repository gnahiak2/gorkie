<div align="center">
  <img alt="Kumo banner" src="./.github/banner.png" />
  <h1>Kumo</h1>
  <p>An AI assistant for Slack, built on Mastra.</p>
</div>

## Introduction

Kumo answers mentions, DMs, and subscribed threads, and runs code in a
sandbox to get those answers. It also runs recurring scheduled tasks on its
own.

The bot is a long-lived Bun process. [Mastra][mastra]'s built-in
[channels][channels] feature handles Slack events, wiring the [Vercel Chat
SDK][chat-sdk] Slack adapter to HTTP webhooks while the agent runs on Mastra's
native runtime. A minimal Bun listener serves `POST /slack/kumo/events` (every
request signature-verified by the adapter) and `GET`/`HEAD /slack/kumo/healthz`
on `WEBHOOK_PORT`; the Mastra API stays bound to loopback. Each Slack thread gets
its own [bubblewrap][bwrap] sandbox directory, so Kumo runs commands and
inspects files without exposing the host's files or environment.

## Features

- Slack-native replies for mentions, DMs, and subscribed thread follow-ups,
  streamed as they generate, with a typing indicator.
- Moderator bans: `/kumo ban @user [90m|12h|7d|2w|perm] [reason]` (or `!ban` in a thread), `unban` and `bans`, plus `provider [commandcode|deepseek]`
  to switch the preferred chat model provider at runtime; `/kumo help` or `!help` lists every command,
  limited to `MODERATORS`, logged as cards with an Unban button in the logs
  channel (`LOGS_CHANNEL`). A banned person is turned away everywhere,
  including tool approval buttons, App Home, and their scheduled tasks.
- Optional opt-in allowlist (`OPT_IN_CHANNEL`): gate access to members of one
  channel, with an in-Slack opt-in card for everyone else.
- Per-thread [bubblewrap][bwrap] sandboxes (Mastra `LocalSandbox`): a private
  directory per thread, read-only system paths, a fresh `/proc` and no host
  environment. Each thread is capped at 50% of one CPU and 1 GB of RAM through
  cgroups, except for commands run on behalf of `MODERATORS`.
  Full filesystem access (`read_file`/`write_file`/`edit_file`/`list_files`/
  `delete_file`/`file_stat`) plus shell command execution
  (`execute_command`) with background process support (`get_process_output`,
  `kill_process`).
- Delegated helper agents for research (Slack and web lookups) and codebase
  exploration (read-only workspace inspection), so multi-step digging stays
  out of the main conversation.
- Web search and page fetching via [Exa][exa], plus a Slack "code mode" tool
  for query-driven or exhaustive conversation analysis.
- Slack-native tools: read/summarize conversation history, list threads and
  channels, inspect channels and users, post to another thread/channel/DM,
  upload and download files, react, leave a thread. It reads only the current
  conversation and public channels, and DMs only the person who asked.
- Slack Canvas tools: create, list, read, edit, and look up sections.
- Recurring scheduled tasks (cron-based, create/list/pause/resume/delete).
  Each run posts back into the conversation where it was scheduled.
- Most tools load on demand through tool search, so the base tool list and the
  prompt stay small.
- [Observational Memory][om] compresses a long conversation into an
  observation log instead of carrying the full raw history.
- Mastra Observability tracing, stored in PostgreSQL alongside the rest of the
  bot's state.

See [TODO.md](./TODO.md) for open work and known issues.

## Tech stack

- [Bun][bun] and TypeScript
- [Mastra][mastra], agent runtime + [channels][channels]
- [Vercel Chat SDK][chat-sdk] with `@chat-adapter/slack` (via Mastra channels)
- Chat models through [CommandCode][commandcode] via Mastra's model router,
  `deepseek/deepseek-v4.1-flash` first and `google/gemini-3.5-flash` as the
  fallback when it fails. With `DEEPSEEK_API_KEY` set, DeepSeek's own API is
  tried after both. Moderators can switch the preferred provider at runtime
  with `!provider deepseek` (or `/kumo provider deepseek`), which puts DeepSeek
  first and keeps CommandCode as the fallback; `!provider commandcode` switches
  back
- [bubblewrap][bwrap] sandboxes through Mastra's `LocalSandbox`
- [Exa][exa] for web search and page fetching
- [PostgreSQL][postgres] via `@mastra/pg`, for agent state and observability
  traces

## Getting started

Create a new [Slack app](https://api.slack.com/apps) from a manifest using
[`slack-manifest.json`](./slack-manifest.json), which sets the webhook request
URLs (replace `YOUR_DOMAIN` with the public HTTPS host that reaches
`WEBHOOK_PORT`), the App Home, scopes, and event subscriptions. Copy the app's
Signing Secret from Basic Information into `SLACK_SIGNING_SECRET`. You also
need [Bun][bun], a [PostgreSQL][postgres] database, an [Exa][exa] API key, and
a [CommandCode][commandcode] key for chat models. The sandbox needs Linux with
`bwrap`, `git`, `node` and the usual tools on the host, and cgroup v2 with
delegation (see [Sandbox](#sandbox)).

```bash
# Clone this repository
git clone https://github.com/techwithanirudh/Kumo.git

# Install dependencies
bun install

# Copy and fill in the environment
cp .env.example .env

# Run the bot locally (also serves Mastra Studio at http://localhost:4111)
bun run dev
```

Slack delivers events over HTTPS, so local development needs a public HTTPS
tunnel pointing at the webhook listener (`WEBHOOK_PORT`, default 3000), for
example `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`.
Set Slack's Event Subscriptions request URL, Interactivity request URL, and the
`/kumo` slash command URL to `https://<your-tunnel-host>/slack/kumo/events`. The
Mastra API on `HOST` (`127.0.0.1` by default) stays unreachable from outside;
do not forward it through the tunnel. It logs `[agent] online` once ready, and
`GET`/`HEAD /slack/kumo/healthz` answers 200 from then on (503 before). Point an
external HTTP monitor at `https://YOUR_DOMAIN/slack/kumo/healthz`. A ready
`GET` has the body `kumo ok`, for a monitor that matches a keyword. It shows
the listener is ready and reachable, not that Slack tokens or model providers
work.

Do not point the same Slack app's request URLs at two running instances; the
same signed event would be dispatched twice. A reverse proxy in front of the
listener must forward the full `/slack/kumo` path prefix without stripping it;
`/slack/events` and every other path return 404.

For a production-style run: `bun run build` then `bun run start`.

### Run in Docker

`docker compose up --build` builds the image tagged `Kumo:local` from
[`docker-compose.yml`](./docker-compose.yml) and runs it with the variables in
`.env`. The image runs `bun .mastra/output/index.mjs` under `tini` as the `bun`
user, applies the migrations in `drizzle/` on boot, and publishes only the
webhook listener on `127.0.0.1:3000`. Put an HTTPS reverse proxy in front of
that port, forwarding the full `/slack/kumo` path prefix without stripping it,
and point Slack's request URLs at its public domain. The Mastra API port (4111)
is never published.

Postgres stays external, so `DATABASE_URL` must be reachable from inside the
container. The `localhost` value in `.env.example` points at the container
itself, not the host. The compose file forces `NODE_ENV=production`, which
raises the minimum scheduled-task interval and the shutdown drain timeout.

### Sandbox

Commands run through bubblewrap with `--unshare-pid`, a fresh `/proc`, a tmpfs
`/tmp`, read-only system directories and a writable directory per thread under
`SANDBOX_ROOT` (default `.sandbox`, a dedicated volume in Docker). No host
environment variable reaches a command. Networking is shared with the host, an
accepted risk tracked in [TODO.md](./TODO.md).

Each thread's processes share one cgroup with `cpu.max` at 50% of a core,
`memory.max` at 1 GB, no swap and a process cap, except for commands run for a
user in `MODERATORS`. If cgroups cannot be set up, the bot logs a warning at
startup and `SANDBOX_WITHOUT_CGROUPS` decides: `refuse` (the default) fails
limited commands instead of running unconfined, and `fallback` runs them under
the weaker limits below. bubblewrap is mandatory either way; no command ever
runs outside it. Outside Docker the bot sets cgroups up beside its own cgroup,
which needs a delegated cgroup v2 subtree of its own:

```bash
systemd-run --user --scope -p Delegate=yes bun run dev
```

In Docker the entrypoint prepares `SANDBOX_CGROUP_ROOT`, which needs the
relaxed security options in `docker-compose.yml`. Where it cannot make
`/sys/fs/cgroup` writable it warns and starts the bot anyway. The sandbox shares
the host network, so a public repository clones with plain `git` inside it, and
no credential ever enters the sandbox.

The fallback limits, active only when no cgroup exists and
`SANDBOX_WITHOUT_CGROUPS=fallback`, are weaker than cgroups:

- A watchdog polls `/proc` every 250 ms while a thread has limited commands
  running, adds up the resident memory and the processes and threads of all of
  the thread's commands and their descendants, and kills them when the 1 GB or
  512 limit is passed. The result's stderr says which limit it hit. A burst
  between polls can overshoot; `prlimit` (no core files, a per-user process
  ceiling, a CPU time cap equal to the execution timeout) and the container
  limit in `docker-compose.yml` are the backstops.
- CPU has no cap, only `nice -n 10`.
- `/tmp` is a tmpfs of at most 256 MB per command. Its contents are container
  memory that no process's resident size shows.
- There is no address-space limit, because Chrome needs far more than a limit
  that would bite.
- If `/proc` cannot be read the commands are killed.

At startup the bot also runs a trivial bubblewrap command with `--unshare-pid`
and a fresh `/proc` and logs bubblewrap's error if it fails.

### Run on Orchard

Orchard starts the container as root with a handful of capabilities, no
`SYS_ADMIN`, a read-only `/sys/fs/cgroup`, `no_new_privs`, and a 30 second stop
window. Under plain runc bubblewrap cannot create namespaces there, so the
cluster must run pods under gVisor (`runsc`) with `--oci-seccomp=false`, where
bubblewrap works as `bun` (never as root; the entrypoint still drops to `bun`).
Set these in the platform, not in `.env`, which Orchard ignores:

- an HTTPS domain forwarding to the container's port 3000, keeping the full
  `/slack/kumo` path prefix (do not strip it), with Slack's event subscription,
  interactivity, and `/kumo` slash command request URLs set to
  `https://<domain>/slack/kumo/events`
- `SANDBOX_WITHOUT_CGROUPS=fallback`
- `SHUTDOWN_DRAIN_MS=10000`, so the worst-case exit of 25s fits the stop window
- `deploy.resources`, as in `docker-compose.yml`, because the platform gives
  128 MB of memory otherwise
- every secret (`SLACK_*`, `CMD_API_KEY`, `DATABASE_URL`, `CREDENTIALS_KEY`,
  `EXA_API_KEY`), entered in the platform, since it does not interpolate
  `${VAR}` or read `env_file`
- the `/sandbox` volume size, 1 GB by default, raised there: Orchard also reads
  `driver_opts.size`, but Docker's local driver does not accept it the same way

The entrypoint chowns `/sandbox` to `bun` if the volume mounts as root. This
setup is not yet proven on a real cluster (see [TODO.md](./TODO.md)).

### Local Postgres database

The default `DATABASE_URL` in [`.env.example`](./.env.example) points at a
local database named `Kumo`. Mastra creates its tables on first run,
including `mastra_ai_spans`, which holds the observability traces.

## Environment

| Variable | Required | Description |
|---|---|---|
| `SLACK_BOT_TOKEN` | yes | Bot User OAuth token (`xoxb-…`) |
| `SLACK_SIGNING_SECRET` | yes | Slack app signing secret from Basic Information, used to verify every webhook request (signature and 5 minute timestamp window) |
| `WEBHOOK_PORT` | no | Port for the public webhook listener (`POST /slack/kumo/events`, `GET`/`HEAD /slack/kumo/healthz`), bound on `0.0.0.0`. Defaults to 3000 and must differ from the Mastra server port (4111 by default, or `PORT`) |
| `SLACK_USER_TOKEN` | yes | Slack user token, not the bot token, used for public-channel search. Mint it with `search:read.public` only; Kumo verifies the granted scopes on first use and refuses the token if it also carries `search:read.im`, `search:read.mpim`, or `search:read.private`. See [docs/slack-search.md](docs/slack-search.md) |
| `OPT_IN_CHANNEL` | no | Slack channel id gating access to members only (opt-in allowlist); unset means everyone is allowed |
| `LOGS_CHANNEL` | no | Slack channel id where ban and unban cards are posted (invite the bot); unset means no card is posted |
| `MODERATORS` | no | Comma-separated Slack user ids allowed to `/kumo ban` and `/kumo unban`. Their sandbox commands are also exempt from the CPU and memory caps. Empty means nobody can ban |
| `CMD_API_KEY` | yes | CommandCode key, the main chat model provider |
| `DEEPSEEK_API_KEY` | no | DeepSeek API key. Adds DeepSeek's own `deepseek-flash` as the fallback, and lets moderators switch the preferred provider to `deepseek` with `!provider deepseek`. Unset, CommandCode is used and nothing is sent to DeepSeek directly |
| `DATABASE_URL` | yes | Postgres connection string. Also stores Mastra observability traces |
| `SANDBOX_ROOT` | no | Parent directory of the per-thread sandbox directories. Defaults to `<PROJECT_ROOT>/.sandbox` |
| `SANDBOX_CGROUP_ROOT` | no | cgroup v2 directory with `cpu`, `memory` and `pids` enabled for children. Unset, the bot bootstraps one beside its own cgroup |
| `SANDBOX_WITHOUT_CGROUPS` | no | `refuse` (default) fails limited commands when no cgroup can be created; `fallback` runs them under the weaker host-side watchdog and rlimits. See [Sandbox](#sandbox) |
| `SHUTDOWN_DRAIN_MS` | no | Positive integer, how long running turns get to finish on SIGTERM. Defaults to 120000 in production and 10000 otherwise. The worst-case exit is 2 x this + 5s |
| `CREDENTIALS_KEY` | yes | Encrypts connected MCP server tokens at rest (`openssl rand -base64 32`) |
| `EXA_API_KEY` | yes | Exa key, powers `search_web`/`fetch_url` |

See [`.env.example`](./.env.example) for the full annotated list.

## Project structure

```text
src/
  env.ts                        Zod-validated environment
  mastra/
    index.ts                    Mastra instance: Postgres, Observability, logger, agents
    config.ts                   Sandbox and agent config
    providers.ts                Model gateway definitions (orchestrator, summarizer, scout, explorer, images)
    agents/orchestrator.ts      The agent: model, instructions, memory, tools, channels
    agents/research.ts          Delegated Slack/web research helper agent
    agents/explore.ts           Delegated read-only codebase exploration helper agent
    chat/                       Chat SDK client, handlers, typing status
    webhook/                    Slack HTTP listener (POST /slack/kumo/events, GET/HEAD /slack/kumo/healthz) and shutdown worker
    workspace/                  bubblewrap sandbox workspace (per-thread directory, cgroup limits, fallback watchdog)
    tools/                      Tool registry: Slack, canvas, scheduled tasks, sandbox, web, code mode
    processors/                 Input/output processors (delegated tools, sandbox, tool media)
    prompts/                    System prompt sections (core, personality, Slack, tools)
    mcp/                        MCPClient scaffold for connecting external MCP servers
```

Constructing the Mastra instance registers the agent. The entry point starts
the Slack webhook listener before channels initialise, answers `GET`/`HEAD
/slack/kumo/healthz` with 503 until events are registered, and stops accepting
new requests before draining running turns on shutdown.

## Development

```bash
bun run dev             # Mastra Studio and the Slack bot
bun run build           # Production build
bun run start           # Run the production build
bun run typecheck
bun run test            # bun test; real-sandbox tests skip where bubblewrap cannot run
bun run check           # Biome/ultracite
bun run check:spelling
```

## License

[AGPL-3.0](./LICENSE)

[mastra]: https://mastra.ai
[channels]: https://mastra.ai/docs/channels/overview
[chat-sdk]: https://github.com/vercel/chat-sdk
[bwrap]: https://github.com/containers/bubblewrap
[exa]: https://exa.ai
[commandcode]: https://commandcode.ai
[postgres]: https://www.postgresql.org
[bun]: https://bun.sh
[om]: https://mastra.ai/docs/memory/observational-memory
