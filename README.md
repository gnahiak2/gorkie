<div align="center">
  <img alt="gorkie banner" src="./.github/banner.png" />
  <h1>gorkie</h1>
  <p>An AI assistant for Slack, built on Mastra.</p>
</div>

## Introduction

gorkie answers mentions, DMs, and subscribed threads, and runs code in a
sandbox to get those answers. It also runs recurring scheduled tasks on its
own.

The bot is a long-lived Bun process. [Mastra][mastra]'s built-in
[channels][channels] feature handles Slack events, wiring the [Vercel Chat
SDK][chat-sdk] Slack adapter in Socket Mode while the agent runs on Mastra's
native runtime. Each Slack thread gets its own [bubblewrap][bwrap] sandbox
directory, so gorkie runs commands and inspects files without exposing the
host's files or environment.

## Features

- Slack-native replies for mentions, DMs, and subscribed thread follow-ups,
  streamed as they generate, with a typing indicator.
- Moderator bans: `/gorkie ban @user [90m|12h|7d|2w|perm] [reason]` (or `!ban` in a thread), `unban` and `bans`; `/gorkie help` or `!help` lists every command,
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
  fallback when it fails
- [bubblewrap][bwrap] sandboxes through Mastra's `LocalSandbox`
- [Exa][exa] for web search and page fetching
- [PostgreSQL][postgres] via `@mastra/pg`, for agent state and observability
  traces

## Getting started

Create a new [Slack app](https://api.slack.com/apps) from a manifest using
[`slack-manifest.json`](./slack-manifest.json), which turns on Socket Mode,
the App Home, scopes, and event subscriptions. You also need [Bun][bun], a
[PostgreSQL][postgres] database, an [Exa][exa] API key, and a
[CommandCode][commandcode] key for chat models. The sandbox needs Linux with
`bwrap`, `git`, `node` and the usual tools on the host, and cgroup v2 with
delegation (see [Sandbox](#sandbox)).

```bash
# Clone this repository
git clone https://github.com/techwithanirudh/gorkie.git

# Install dependencies
bun install

# Copy and fill in the environment
cp .env.example .env

# Run the bot locally (also serves Mastra Studio at http://localhost:4111)
bun run dev
```

Local development uses Slack Socket Mode, so the bot needs no public HTTP
tunnel to receive Slack events. It logs `[gorkie] online` once connected.

Do not run two local instances against the same Slack app token. Their Socket
Mode connections race, and the resulting behavior is hard to diagnose.

For a production-style run: `bun run build` then `bun run start`.

### Run in Docker

`docker compose up --build` builds the image tagged `gorkie:local` from
[`docker-compose.yml`](./docker-compose.yml) and runs it with the variables in
`.env`. The image runs `bun .mastra/output/index.mjs` under `tini` as the `bun`
user, applies the migrations in `drizzle/` on boot, and publishes no ports,
because Socket Mode only dials out to Slack.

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
user in `MODERATORS`. If cgroups cannot be set up, limited commands fail
instead of running unconfined. Outside Docker the bot sets them up beside its
own cgroup, which needs a delegated cgroup v2 subtree of its own:

```bash
systemd-run --user --scope -p Delegate=yes bun run dev
```

In Docker the entrypoint prepares `SANDBOX_CGROUP_ROOT`, which needs the
relaxed security options in `docker-compose.yml`. GitHub network operations run
on the host, so the sandbox never holds a token: see
[docs/brokered-git.md](./docs/brokered-git.md).

### Local Postgres database

The default `DATABASE_URL` in [`.env.example`](./.env.example) points at a
local database named `gorkie`. Mastra creates its tables on first run,
including `mastra_ai_spans`, which holds the observability traces.

## Environment

| Variable | Required | Description |
|---|---|---|
| `SLACK_BOT_TOKEN` | yes | Bot User OAuth token (`xoxb-…`) |
| `SLACK_APP_TOKEN` | yes | App-level token with `connections:write` (`xapp-…`) |
| `SLACK_USER_TOKEN` | yes | Slack user token, not the bot token, used for public-channel search. Mint it with `search:read.public` only; gorkie verifies the granted scopes on first use and refuses the token if it also carries `search:read.im`, `search:read.mpim`, or `search:read.private`. See [docs/slack-search.md](docs/slack-search.md) |
| `OPT_IN_CHANNEL` | no | Slack channel id gating access to members only (opt-in allowlist); unset means everyone is allowed |
| `LOGS_CHANNEL` | no | Slack channel id where ban and unban cards are posted (invite the bot); unset means no card is posted |
| `MODERATORS` | no | Comma-separated Slack user ids allowed to `/gorkie ban` and `/gorkie unban`. Their sandbox commands are also exempt from the CPU and memory caps. Empty means nobody can ban |
| `CMD_API_KEY` | yes | CommandCode key, the only chat model provider |
| `DATABASE_URL` | yes | Postgres connection string. Also stores Mastra observability traces |
| `SANDBOX_ROOT` | no | Parent directory of the per-thread sandbox directories. Defaults to `<PROJECT_ROOT>/.sandbox` |
| `SANDBOX_CGROUP_ROOT` | no | cgroup v2 directory with `cpu`, `memory` and `pids` enabled for children. Unset, the bot bootstraps one beside its own cgroup |
| `CREDENTIALS_KEY` | yes | Encrypts connected GitHub and MCP tokens at rest (`openssl rand -base64 32`) |
| `GITHUB_APP_SLUG` | yes | The app's URL slug, used to link people to the install page |
| `GITHUB_APP_CLIENT_ID` | yes | GitHub App client id, for the App Home sign-in (see [docs/github-app.md](./docs/github-app.md)) |
| `GITHUB_APP_CLIENT_SECRET` | yes | GitHub App client secret, used to refresh expiring user tokens |
| `EXA_API_KEY` | yes | Exa key, powers `search_web`/`fetch_url` |
| `AGENTMAIL_API_KEY` | no | Enables the host-side `agentmail_*` tools for `gorkie@agentmail.to`. The key never reaches the sandbox |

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
    workspace/                  bubblewrap sandbox workspace (per-thread directory, cgroup limits)
    tools/                      Tool registry: Slack, canvas, scheduled tasks, sandbox, web, code mode
    processors/                 Input/output processors (delegated tools, sandbox, tool media)
    prompts/                    System prompt sections (core, personality, Slack, tools)
    mcp/                        MCPClient scaffold for connecting external MCP servers
```

Constructing the Mastra instance registers the agent, which opens the Slack
Socket Mode connection.

## Development

```bash
bun run dev             # Mastra Studio and the Slack bot
bun run build           # Production build
bun run start           # Run the production build
bun run typecheck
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
