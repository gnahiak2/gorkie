#!/bin/sh
set -eu

cgroup=/sys/fs/cgroup

# Docker mounts /sys/fs/cgroup read-only unless the container is privileged.
mount -o remount,rw "$cgroup"

# A cgroup that enables controllers for children cannot hold processes itself,
# so everything in the root moves into a leaf first.
mkdir -p "$cgroup/init"
for pid in $(cat "$cgroup/cgroup.procs"); do
  echo "$pid" > "$cgroup/init/cgroup.procs" 2>/dev/null || true
done
echo "+cpu +memory +pids" > "$cgroup/cgroup.subtree_control"

# gorkie/ holds the per-thread sandbox cgroups, and the bot runs in its leaf so
# that gorkie/ itself stays free of processes.
mkdir -p "$cgroup/gorkie/bot"
echo "+cpu +memory +pids" > "$cgroup/gorkie/cgroup.subtree_control"
chown -R bun:bun "$cgroup/gorkie"
echo $$ > "$cgroup/gorkie/bot/cgroup.procs"

# setpriv execs, so the bot is the same process as this shell and already sits
# in gorkie/bot. All capabilities go, so the bot and everything it spawns run
# unprivileged; bubblewrap works from an unprivileged user namespace.
exec setpriv --reuid=bun --regid=bun --init-groups \
  --inh-caps=-all --bounding-set=-all --no-new-privs -- "$@"
