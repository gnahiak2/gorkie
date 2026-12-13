# Brokered git credentials in the sandbox

The sandbox holds no GitHub token. `github_checkout` and `github_push_branch` do the network half of git on the host, with the person's token present only in the environment of that one host `git` process, scoped to `https://github.com/` through `http.<url>.extraheader` (`Authorization: Basic base64(x-access-token:TOKEN)`). Nothing is written to `.git/config`, and the sandbox never sees the header.

Ported from [`vercel-labs/eve-software-factory-template`](https://github.com/vercel-labs/eve-software-factory-template) at commit `0d630a2`, then reworked: the credential is no longer injected by a network firewall, because the sandbox is a local bubblewrap process rather than a VM behind one.

## Code

| gorkie | eve |
| --- | --- |
| `tools/github/git.ts` | `agent/lib/github/git-remote.ts` |
| `tools/github/checkout.ts` | `agent/subagents/*/tools/checkout_branch.ts` |
| `tools/github/push.ts` | `agent/subagents/implementer/tools/push_branch.ts` |
| `tools/github/approval.ts` | `agent/lib/github/approval.ts` |
| `tools/github/index.ts` | `agent/extensions/github.ts` |

`github_checkout` clones or fetches and is safe to re-run; gorkie derives `<thread directory>/<owner>__<repo>` per repository. eve's approval policies key on trusted, autonomous, and schedule callers, which gorkie has no equivalent of: every turn is one attended person acting with their own credential, so the only axis is their App Home preset.

## Why the host never runs git inside a sandbox repository

A repository in the sandbox is attacker-controlled: its `.git/config` can set `core.fsmonitor`, `core.sshCommand`, `credential.helper`, `url.*.insteadOf` and more, any of which runs a command or redirects the credential. So host git never gets a `cwd` or `--git-dir` inside a sandbox directory. Every host git process runs with an environment built from nothing (`GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM` at `/dev/null`, `core.hooksPath=/dev/null`, `GIT_ALLOW_PROTOCOL=https`, a scratch `HOME`) in a scratch directory under `SANDBOX_ROOT/.tmp`, which no sandbox can see.

- **Clone:** `git clone --depth=50` into the scratch directory, then `rename` onto `<thread directory>/<owner>__<repo>`. Only the leaf of a fixed path is touched, and rename does not follow it.
- **Re-checkout:** the target branch is fetched into a scratch bare repository, which is renamed into the thread directory as `.fetch-<random>`. The sandbox then runs `git fetch ./.fetch-... refs/heads/fetched` and `git checkout -B <branch> FETCH_HEAD` itself, with no credential, and the directory is removed.
- **Push:** the sandbox resolves `refs/heads/<branch>` to a commit id (validated as a hex id). A scratch bare repository gets `objects/info/alternates` pointing at the checkout's object store, resolved through the contained filesystem, plus a copy of `.git/shallow`. Objects are read as data only. `git --git-dir=<scratch> push <url> <sha>:refs/heads/<branch>` then runs with the header. A shallow rejection runs `fetch --unshallow` in the scratch repository and retries.

Local git inside the sandbox (status, commit, branch) is unchanged. `/etc/gitconfig` disables hook paths system-wide in the Docker image as a belt: hooks only ever run inside bubblewrap.

## Verified

By the offline probe in the change that introduced this design (no GitHub credential involved): a sandbox repository with `core.fsmonitor`, `core.sshCommand` and a `pre-push` hook set, whose objects were read by a host scratch repository through alternates, ran none of them on the host, and the commit was visible through the alternates.

Not verified: a real clone, fetch and push against a private repository with a device-flow token. Do this on first deploy.

`Bearer` returns 401 from GitHub's git endpoint, so the header must be `Basic`. `GIT_TERMINAL_PROMPT=0` is set so a 401 fails instead of waiting for a username prompt.

## Residual risk

This protects the token, not the repository. The sandbox keeps general network egress, so repository contents can leave, which is inherent to running an agent that installs dependencies and runs tests. A checkout also outlives the turn in a directory the whole thread shares, so anyone in that thread can later read the code it pulled down.

The token sits in the bot's process memory and in the environment of a short-lived host `git` child. Sandboxes cannot see either: their pid namespace hides the process and `/proc` is a fresh mount.
