#!/bin/sh
set -eu

cgroup=/sys/fs/cgroup
status=/proc/self/status
sandbox=/sandbox

# Docker mounts /sys/fs/cgroup read-only unless the container is privileged,
# and a Kubernetes platform keeps it read-only. Without a writable cgroup tree
# the bot still starts; it then has no cgroups, and SANDBOX_WITHOUT_CGROUPS
# decides what its commands do.
if remount_error=$(mount -o remount,rw "$cgroup" 2>&1) || [ -w "$cgroup" ]; then
  # A cgroup that enables controllers for children cannot hold processes
  # itself, so everything in the root moves into a leaf first.
  mkdir -p "$cgroup/init"
  for pid in $(cat "$cgroup/cgroup.procs"); do
    echo "$pid" > "$cgroup/init/cgroup.procs" 2>/dev/null || true
  done
  echo "+cpu +memory +pids" > "$cgroup/cgroup.subtree_control"

  # gorkie/ holds the per-thread sandbox cgroups, and the bot runs in its leaf
  # so that gorkie/ itself stays free of processes. Any failure from here on
  # exits, because a half-built tree must not be mistaken for a working one.
  mkdir -p "$cgroup/gorkie/bot"
  echo "+cpu +memory +pids" > "$cgroup/gorkie/cgroup.subtree_control"
  chown -R bun:bun "$cgroup/gorkie"
  echo $$ > "$cgroup/gorkie/bot/cgroup.procs"
else
  echo "docker-entrypoint: warning: $cgroup cannot be made writable ($(echo "${remount_error:-no reason given}" | tr "\n" " ")), so no cgroups are set up and sandbox commands run without them (see SANDBOX_WITHOUT_CGROUPS)" >&2
fi

# A volume mounted over /sandbox may belong to root. Only the directory itself
# changes hands: each thread's directory is created by the bot, as bun.
if [ "$(stat -c %U "$sandbox")" != bun ]; then
  chown bun:bun "$sandbox"
fi

# Dropping the bounding set needs CAP_SETPCAP (bit 8), which a locked-down
# platform may not grant. The other flags do not depend on it.
bounding=--bounding-set=-all
capeff=$(sed -n 's/^CapEff:[[:space:]]*//p' "$status")
if [ $(( 0x${capeff:-0} & 0x100 )) -eq 0 ]; then
  bounding=
  echo "docker-entrypoint: CAP_SETPCAP is missing, so the bounding set is not dropped; no_new_privs and the dropped inheritable set still apply" >&2
fi

# setpriv execs, so the bot is the same process as this shell and already sits
# in gorkie/bot when the cgroup tree exists. All capabilities go, so the bot
# and everything it spawns run unprivileged; bubblewrap works from an
# unprivileged user namespace. $bounding is deliberately unquoted: empty, it
# vanishes.
# shellcheck disable=SC2086
exec setpriv --reuid=bun --regid=bun --init-groups \
  --inh-caps=-all $bounding --no-new-privs -- "$@"
