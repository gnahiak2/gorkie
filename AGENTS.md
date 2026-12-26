# gorkie

This project is a customizable AI assistant for Slack, built on Bun,
TypeScript, Mastra channels, Chat SDK's Slack adapter over HTTP webhooks,
bubblewrap sandboxes, Postgres, and Mastra observability stored in Postgres.

## CRITICAL: Load the `mastra` skill first

Load the `mastra` skill BEFORE any Mastra work, and read the embedded docs/source in `node_modules/@mastra/*` rather than guessing. Mastra APIs change between versions; cached knowledge is usually wrong.

## Setup: use the `wizard` skill

If a person asks how to set up the project, load the `wizard` skill and generate a wizard tailored to their needs (services to configure, where state lives, optional integrations, whether to commit the script).

## TODO and IMPLEMENTED

Two files, and the split matters. `TODO.md` is only what is left. `IMPLEMENTED.md`
is what is finished, and it is where the reasoning lives.

- When the user asks for anything, small or large, add it to `TODO.md`
  immediately, in the right group.
- Tick an item the moment it is done. Once the user has seen it is done, move
  the whole entry to `IMPLEMENTED.md` under a `## YYYY-MM-DD` heading, newest
  first, tagged with the `TODO.md` section it came from.
- Never summarise on the way across. The detail is the point: what was tried,
  what the file and line references were, what turned out to be wrong, and what
  was deliberately not done. A one-line "done" entry is worth nothing later.
- Record the things that did not work too. An item that was built and reverted,
  or a premise that turned out false, belongs in `IMPLEMENTED.md` saying so,
  because the next person will otherwise propose it again.
- This repo is public, so `TODO.md`, `IMPLEMENTED.md`, commit messages and PR text
  describe the change and its technical reasons only. Never quote the owner's
  requests, state their goals or plans, or say where an idea or text came from.
  Licence notices the code needs still stay.
- Before saying you are finished, re-read `TODO.md` and confirm nothing asked
  is left unlogged.

## Mental Model

One Mastra `Agent` (`orchestrator`) serves Slack through Mastra's built-in
`channels`, delegating to `research` and `explore` for scoped subagent work.
Channels owns webhook verification and dispatch, streaming, live tool widgets,
typing status, thread-history backfill, and `MastraStateAdapter`.

Slack traffic reaches a separate minimal Bun listener
(`src/mastra/webhook/listener.ts`) on `0.0.0.0:WEBHOOK_PORT` (default 3000)
serving only `POST /slack/kumo/events` and `GET`/`HEAD /slack/kumo/healthz`. Every webhook request is
signature-verified by the Slack adapter with `SLACK_SIGNING_SECRET` before
dispatch, and the listener returns 503 until channels and events are ready.
The Mastra API has no auth of its own and stays bound to `HOST` (default
`127.0.0.1`, port 4111 by default); never publish it or proxy the listener to
it.

The agent brain runs on the host. Code execution runs in a per-thread **bubblewrap** sandbox: Mastra's `LocalSandbox` with `isolation: 'bwrap'` over one directory per Slack thread under `SANDBOX_ROOT` (`src/mastra/workspace/sandbox.ts`). Each command gets its own pid namespace, a fresh `/proc`, a tmpfs `/tmp` and read-only system paths, with an empty environment: model keys, Slack tokens, and DB credentials live on the host and never enter the sandbox. Host-side reads and writes of sandbox files go through a contained `LocalFilesystem` (`workspace/filesystem.ts`), never raw `fs`, because the sandbox can plant symlinks. Public repositories clone there with plain `git`; there is no GitHub integration and no way to push.

Every thread's sandbox processes share one cgroup (`workspace/limits.ts`): 50% of one CPU, 1 GB RAM, no swap, a pids cap (`sandbox.limits` in `config.ts`). Commands run for a user in `MODERATORS` are exempt, decided per command from the requesting Slack user; an unknown user is limited. If the cgroup cannot be set up, `SANDBOX_WITHOUT_CGROUPS` decides: `refuse` (default) fails a limited command rather than running it unconfined, and `fallback` runs it, still inside bwrap, under a host-side watchdog (`workspace/watchdog.ts`: polls `/proc`, kills the thread's commands over the memory or process limit) plus `nice`, `prlimit` and a sized `/tmp`. The fallback is weaker (polled not enforced, no CPU cap) and exists for platforms such as Orchard where no cgroup can be created; there is never an unsandboxed path. `docker-entrypoint.sh` warns and continues when `/sys/fs/cgroup` cannot be made writable, skips only the bounding-set drop when CAP_SETPCAP is missing, and the bot must never run as root. The sandbox shares the host network, an accepted risk: it can reach the unauthenticated Mastra API and the Docker network (see `TODO.md`).

Storage is **Postgres** for agent memory and channel state. Long-term memory uses
thread-scoped **Observational Memory**.
Observability traces go to the same **Postgres** database, in every
environment, through `MastraStorageExporter` on the app's `postgresStore`
(`src/mastra/index.ts`). `@mastra/pg` implements the storage observability
domain (`ObservabilityPG`), so `MastraStorageExporter` writes spans to the
`mastra_ai_spans` table, which Mastra creates on first init rather than the
drizzle migrations in `drizzle/`. Query traces directly with SQL, for example
`SELECT * FROM mastra_ai_spans WHERE "traceId" = '...' ORDER BY "startedAtZ"`
or filter a whole conversation by `"sessionId"`. There is no separate local
trace file and no writer lock, so query it while the server is running.

`slackIdentity` (`src/mastra/observability/slack-identity.ts`) stamps the Slack
identity onto the root span, so `sessionId` is the Slack thread and every turn
of a conversation collapses into one session, with `userId`, `channelId` and
`messageId` in the span metadata. The Slack feedback buttons and the
`submit_feedback` tool call `observability.addFeedback`, but the Postgres
observability domain does not implement feedback storage, so the storage
exporter logs one "does not support batch creating feedback" warning and drops
those events.

## Boundaries

- Never run user/agent code outside the bwrap sandbox. Nothing agent-controlled touches the host OS, and no host git ever reads a sandbox repository's config or hooks.
- Never put secrets (model keys, Slack tokens, DB creds) into the sandbox.
- Never hand-roll what channels already does (streaming, history fetch, multi-user prefixes). Control it through `handlers`, `threadContext`, and subscription state.
- Never read `process.env` outside `src/env.ts`.
- Ask first: dependency changes, schema-shape changes, destructive git operations.
- Every model in `src/mastra/providers.ts` must hold at least 1M input tokens. The orchestrator, `research` and `explore` share one fallback ladder, so a short-context entry does not degrade one agent, it breaks whichever agent happens to fail over onto it mid-thread. Check the context window on models.dev before adding one. Separately, `agent.maxTokens.output` must stay under the smallest output cap in use (65,536, `google/gemini-3.5-flash` behind `commandcode`), which is also why Observational Memory overrides Mastra's 100,000 default.
- Never start, restart, or kill `mastra dev`/`mastra start`/the built server on your own initiative. This is a live Slack bot; the user runs it themselves, and two instances sharing the same Slack webhook URL or app cause real, confusing duplicate-event failures. If you must verify a code change actually works, ask the user to test it in their own running instance, or use `mastra api` against whatever they already have running instead of launching a new process.

## Coding Rules

Always read and follow [CODING_STANDARDS.md](./CODING_STANDARDS.md) before
writing or modifying code. It is the source of truth for coding rules.

- Inline over extract: no one-shot helpers or wrappers.
- Avoid one-use constants: inline single-use literals.
- Dict params: a function with more than one parameter takes a single options object.
- Small functions: prefer early returns over nesting.
- No type casts to silence TypeScript: validate with Zod at boundaries instead.
- No what-comments, no JSDoc. Comment only a non-obvious *why*.
- Types live in `src/mastra/types/`, not scattered across modules.
- Direct names: delete dead wrappers instead of renaming them.
- No em dashes anywhere (markdown, prose, comments, replies). Use a comma, colon, or period instead.

## Validation

After code changes:

1. `bun run typecheck`
2. `bun run check` (Biome/ultracite) and `bun run check:spelling`
3. `bun test` (tests live in `tests/`, outside the production build; the real-sandbox ones skip with a printed reason where bubblewrap cannot run)

## Resources

- [Mastra Documentation](https://mastra.ai/llms.txt)
- [Skills Discovery](https://mastra.ai/.well-known/skills/index.json)
- [Run and setup guide](./README.md)

<!-- BEGIN @agent-native/skills -->
When long-running or parallel work needs usage-limit checks, use the /stay-within-limits skill always.
<!-- END @agent-native/skills -->
